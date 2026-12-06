'use strict';

/**
 * Cifrado de la config que el hub entrega a cada controlador por la LAN.
 *
 * El chunk `secrets` (clave HMAC de credenciales) y los buckets de personas no pueden viajar en
 * claro: con la clave, los hashes de DNI/PIN/tarjeta se revierten probando todos los números.
 * El hub sella la respuesta de GET /edge/config/chunks a la clave Ed25519 enrolada del equipo que
 * firmó la request; solo ese equipo, con su clave privada, la abre.
 *
 * Esquema (sin dependencias, solo `crypto`):
 *   - Ed25519 → X25519 (misma conversión que libsodium crypto_sign_ed25519_*_to_curve25519).
 *   - X25519 efímero del hub por respuesta + ECDH con la clave del equipo.
 *   - HKDF-SHA256(salt = epk ‖ pk_equipo, info = contexto + deviceId) → AES-256-GCM.
 *   - AAD = contexto + deviceId + epk: un sobre de otro equipo o de otro uso no abre.
 */

const crypto = require('crypto');
const { toPublicKey, toPrivateKey } = require('./lanSign');

const ALG = 'X25519-HKDF-SHA256-A256GCM';
const CONTEXT = 'mss-edge/config-chunks/v1';

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const P = (1n << 255n) - 19n;

function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function leToBigInt(buf) {
  let n = 0n;
  for (let i = buf.length - 1; i >= 0; i -= 1) n = (n << 8n) | BigInt(buf[i]);
  return n;
}

function bigIntToLe32(n) {
  const out = Buffer.alloc(32);
  let v = n;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

const rawOf = (key, type) => {
  const der = key.export({ format: 'der', type });
  return der.subarray(der.length - 32);
};

/** Clave pública X25519 (KeyObject) equivalente a una pública Ed25519: u = (1 + y) / (1 - y) mod p. */
function x25519PublicFromEd25519(edPublicKey) {
  const ed = toPublicKey(edPublicKey);
  if (ed.asymmetricKeyType !== 'ed25519') throw new TypeError('configSeal: se esperaba una clave Ed25519');
  const raw = Buffer.from(rawOf(ed, 'spki'));
  raw[31] &= 0x7f;
  const y = leToBigInt(raw);
  if (y >= P) throw new TypeError('configSeal: clave Ed25519 inválida');
  const den = (1n - y + P) % P;
  if (den === 0n) throw new TypeError('configSeal: clave Ed25519 inválida');
  const u = ((1n + y) * modPow(den, P - 2n, P)) % P;
  return crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, bigIntToLe32(u)]), format: 'der', type: 'spki' });
}

/** Clave privada X25519 (KeyObject) derivada de la semilla Ed25519: SHA-512(semilla)[0..32] recortado. */
function x25519PrivateFromEd25519(edPrivateKey) {
  const ed = toPrivateKey(edPrivateKey);
  if (ed.asymmetricKeyType !== 'ed25519') throw new TypeError('configSeal: se esperaba una clave Ed25519');
  const h = crypto.createHash('sha512').update(rawOf(ed, 'pkcs8')).digest();
  const scalar = Buffer.from(h.subarray(0, 32));
  h.fill(0);
  scalar[0] &= 248;
  scalar[31] &= 127;
  scalar[31] |= 64;
  const key = crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, scalar]), format: 'der', type: 'pkcs8' });
  scalar.fill(0);
  return key;
}

function deriveKey(shared, epkRaw, recipientRaw, deviceId) {
  if (shared.every((b) => b === 0)) throw new Error('configSeal: secreto compartido inválido');
  const info = Buffer.from(`${CONTEXT}\n${deviceId}`, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([epkRaw, recipientRaw]), info, 32));
}

const aadFor = (deviceId, epkB64) => Buffer.from(`${CONTEXT}\n${ALG}\n${deviceId}\n${epkB64}`, 'utf8');

/**
 * Sella `payload` (JSON) para un equipo.
 * @param {any} payload
 * @param {{ publicKey:any, deviceId:string }} recipient  clave Ed25519 enrolada del equipo
 * @returns {{alg:string, kid:string, epk:string, iv:string, ct:string, tag:string}}
 */
function seal(payload, { publicKey, deviceId }) {
  if (!deviceId) throw new TypeError('configSeal: falta deviceId');
  const recipient = x25519PublicFromEd25519(publicKey);
  const eph = crypto.generateKeyPairSync('x25519');
  const epkRaw = rawOf(eph.publicKey, 'spki');
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recipient });
  const key = deriveKey(shared, epkRaw, rawOf(recipient, 'spki'), String(deviceId));
  shared.fill(0);
  const epk = epkRaw.toString('base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor(String(deviceId), epk));
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
  key.fill(0);
  return {
    alg: ALG,
    kid: String(deviceId),
    epk,
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

/**
 * Abre un sobre de `seal`. Lanza si no es para este equipo o si fue alterado.
 * @param {object} envelope
 * @param {{ privateKey:any, deviceId:string }} me  clave Ed25519 privada del equipo
 */
function open(envelope, { privateKey, deviceId }) {
  const e = envelope;
  if (!e || typeof e !== 'object' || e.alg !== ALG) throw new Error('configSeal: sobre inválido');
  if (!deviceId || e.kid !== String(deviceId)) throw new Error('configSeal: el sobre es para otro equipo');
  for (const f of ['epk', 'iv', 'ct', 'tag']) {
    if (typeof e[f] !== 'string') throw new Error('configSeal: sobre inválido');
  }
  const epkRaw = Buffer.from(e.epk, 'base64');
  const iv = Buffer.from(e.iv, 'base64');
  const tag = Buffer.from(e.tag, 'base64');
  if (epkRaw.length !== 32 || iv.length !== 12 || tag.length !== 16) throw new Error('configSeal: sobre inválido');
  const mine = x25519PrivateFromEd25519(privateKey);
  const epk = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, epkRaw]), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: mine, publicKey: epk });
  const key = deriveKey(shared, epkRaw, rawOf(crypto.createPublicKey(mine), 'spki'), String(deviceId));
  shared.fill(0);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aadFor(String(deviceId), e.epk));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(e.ct, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch (_) {
    throw new Error('configSeal: no se pudo abrir el sobre');
  } finally {
    key.fill(0);
  }
}

module.exports = { ALG, seal, open, x25519PublicFromEd25519, x25519PrivateFromEd25519 };
