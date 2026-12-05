'use strict';

/**
 * Certificado TLS del API de guardia del hub, sin dependencias externas.
 *
 * Con `lan.tls.certFile` y `lan.tls.keyFile` se usa ese par (p. ej. de la CA de la empresa).
 * Si no, el hub arma en `<dataDir>/tls/` una CA propia (`hub-ca.pem`, se instala una vez en
 * los navegadores de guardia) y un certificado de servidor firmado por ella para las IP del
 * equipo, `localhost`, el nombre del equipo, el host de `lan.publicUrl` y `lan.tls.hosts`.
 * Si cambia la IP se rehace solo el certificado de servidor: la CA instalada sigue valiendo.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;
const CA_DAYS = 10 * 365;
// Los navegadores de Apple rechazan certificados de servidor de más de 825 días.
const LEAF_DAYS = 825;
const RENEW_BEFORE_MS = 30 * DAY_MS;

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  subjectKeyId: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  authorityKeyId: '2.5.29.35',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1'
};

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const octets = (buf) => tlv(0x04, buf);
const bits = (buf, unused = 0) => tlv(0x03, Buffer.from([unused]), buf);
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));

function oid(dotted) {
  const arcs = dotted.split('.').map(Number);
  const out = [40 * arcs[0] + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const chunk = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

function integer(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function time(ms) {
  const iso = new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const year = Number(iso.slice(0, 4));
  return year < 2050 ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${iso}Z`));
}

function name(cn) {
  return seq(
    set(seq(oid(OID.organization), utf8('MSS Guard'))),
    set(seq(oid(OID.commonName), utf8(cn)))
  );
}

function extension(id, critical, value) {
  return critical ? seq(oid(id), bool(true), octets(value)) : seq(oid(id), octets(value));
}

function keyId(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]);
  return crypto.createHash('sha1').update(point).digest();
}

function subjectAltNames(hosts) {
  const names = [];
  for (const host of hosts) {
    const kind = net.isIP(host);
    if (kind === 4) names.push(tlv(0x87, Buffer.from(host.split('.').map(Number))));
    else if (kind === 6) names.push(tlv(0x87, ipv6Bytes(host)));
    else names.push(tlv(0x82, Buffer.from(host, 'ascii')));
  }
  return seq(...names);
}

function ipv6Bytes(addr) {
  const [head, tail = ''] = addr.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = addr.includes('::') ? new Array(8 - left.length - right.length).fill('0') : [];
  const groups = [...left, ...fill, ...right];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2));
  return out;
}

function toPem(der, label) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/**
 * Firma un certificado X.509 v3 con ECDSA P-256 / SHA-256.
 * @returns {string} PEM
 */
function issueCertificate({ subjectCn, subjectKey, issuerCn, issuerKey, issuerPublicKey, days, nowMs, ca = false, hosts = [] }) {
  const algorithm = seq(oid(OID.ecdsaWithSha256));
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const extensions = [
    extension(OID.basicConstraints, true, ca ? seq(bool(true), integer(Buffer.from([0]))) : seq()),
    extension(OID.keyUsage, true, ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0x80]), 7)),
    extension(OID.subjectKeyId, false, octets(keyId(subjectKey))),
    extension(OID.authorityKeyId, false, seq(tlv(0x80, keyId(issuerPublicKey))))
  ];
  if (!ca) {
    extensions.push(extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))));
    extensions.push(extension(OID.subjectAltName, false, subjectAltNames(hosts)));
  }
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    name(issuerCn),
    seq(time(nowMs - DAY_MS), time(nowMs + days * DAY_MS)),
    name(subjectCn),
    subjectKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...extensions))
  );
  const signature = crypto.sign('sha256', tbs, { key: issuerKey, dsaEncoding: 'der' });
  return toPem(seq(tbs, algorithm, bits(signature)), 'CERTIFICATE');
}

function newKey() {
  return crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
}

function keyPem(privateKey) {
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}

/** Nombres que el certificado de servidor tiene que cubrir. */
function wantedHosts({ publicUrl = null, hosts = [] } = {}) {
  const out = new Set(['localhost', '127.0.0.1', '::1']);
  const hostname = String(os.hostname() || '').trim().toLowerCase();
  if (/^[a-z0-9.-]+$/.test(hostname)) {
    out.add(hostname);
    if (!hostname.includes('.')) out.add(`${hostname}.local`);
  }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.internal) continue;
      if (iface.family === 'IPv4' || iface.family === 4) out.add(iface.address);
    }
  }
  if (publicUrl) {
    try { out.add(new URL(publicUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()); } catch (_) { /* URL inválida: se ignora */ }
  }
  for (const h of hosts || []) if (h) out.add(String(h).trim().toLowerCase());
  return [...out].filter(Boolean);
}

function readIfExists(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
}

function writeSecret(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
}

function certCovers(cert, hosts) {
  return hosts.every((h) => (net.isIP(h) ? cert.checkIP(h) : cert.checkHost(h)));
}

function usable(cert, nowMs) {
  return Date.parse(cert.validFrom) <= nowMs && Date.parse(cert.validTo) - RENEW_BEFORE_MS > nowMs;
}

function loadOrCreateCa(dir, label, nowMs) {
  const certFile = path.join(dir, 'hub-ca.pem');
  const keyFile = path.join(dir, 'hub-ca.key.pem');
  const certPem = readIfExists(certFile);
  const keyText = readIfExists(keyFile);
  if (certPem && keyText) {
    try {
      const cert = new crypto.X509Certificate(certPem);
      const privateKey = crypto.createPrivateKey(keyText);
      if (cert.ca && usable(cert, nowMs) && cert.checkPrivateKey(privateKey)) {
        return { cert, certPem, privateKey, created: false };
      }
    } catch (_) { /* se rehace */ }
  }
  const { privateKey, publicKey } = newKey();
  const cn = `MSS Guard hub ${label} CA`;
  const pem = issueCertificate({
    subjectCn: cn, subjectKey: publicKey, issuerCn: cn, issuerKey: privateKey, issuerPublicKey: publicKey,
    days: CA_DAYS, nowMs, ca: true
  });
  writeSecret(keyFile, keyPem(privateKey));
  fs.writeFileSync(certFile, pem);
  return { cert: new crypto.X509Certificate(pem), certPem: pem, privateKey, created: true };
}

/**
 * Par TLS del hub: el configurado o el autogenerado.
 * @returns {{ key:string, cert:string, ca:string|null, caFile:string|null, fingerprint256:string, generated:boolean }}
 */
function loadTlsCredentials({ tls = {}, dataDir, deviceId = 'hub', publicUrl = null, now = Date.now } = {}) {
  if (tls.certFile || tls.keyFile) {
    if (!tls.certFile || !tls.keyFile) throw new Error('config del hub: lan.tls necesita certFile y keyFile juntos');
    const cert = fs.readFileSync(tls.certFile, 'utf8');
    const key = fs.readFileSync(tls.keyFile, 'utf8');
    const x509 = new crypto.X509Certificate(cert);
    if (!x509.checkPrivateKey(crypto.createPrivateKey(key))) {
      throw new Error('config del hub: lan.tls.keyFile no corresponde a lan.tls.certFile');
    }
    return { key, cert, ca: null, caFile: null, fingerprint256: x509.fingerprint256, generated: false };
  }
  if (!dataDir) throw new Error('config del hub: falta dataDir para guardar el certificado TLS');
  const nowMs = Number(now());
  const dir = path.join(dataDir, 'tls');
  fs.mkdirSync(dir, { recursive: true });
  const label = String(deviceId).replace(/[^\w.-]/g, '').slice(0, 40) || 'hub';
  const ca = loadOrCreateCa(dir, label, nowMs);
  const hosts = wantedHosts({ publicUrl, hosts: tls.hosts });

  const certFile = path.join(dir, 'hub-cert.pem');
  const keyFile = path.join(dir, 'hub-cert.key.pem');
  let certPem = ca.created ? null : readIfExists(certFile);
  let keyText = ca.created ? null : readIfExists(keyFile);
  let reuse = false;
  if (certPem && keyText) {
    try {
      const cert = new crypto.X509Certificate(certPem);
      reuse = cert.checkIssued(ca.cert) && cert.verify(ca.cert.publicKey)
        && usable(cert, nowMs) && certCovers(cert, hosts)
        && cert.checkPrivateKey(crypto.createPrivateKey(keyText));
    } catch (_) {
      reuse = false;
    }
  }
  if (!reuse) {
    const { privateKey, publicKey } = newKey();
    certPem = issueCertificate({
      subjectCn: label, subjectKey: publicKey, issuerCn: `MSS Guard hub ${label} CA`,
      issuerKey: ca.privateKey, issuerPublicKey: ca.cert.publicKey, days: LEAF_DAYS, nowMs, hosts
    });
    keyText = keyPem(privateKey);
    writeSecret(keyFile, keyText);
    fs.writeFileSync(certFile, certPem);
  }
  return {
    key: keyText,
    cert: `${certPem}${ca.certPem}`,
    ca: ca.certPem,
    caFile: path.join(dir, 'hub-ca.pem'),
    fingerprint256: ca.cert.fingerprint256,
    generated: true
  };
}

module.exports = { loadTlsCredentials, issueCertificate, wantedHosts };
