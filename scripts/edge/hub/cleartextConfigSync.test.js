'use strict';

/**
 * La descarga de config hub → controlador no debe dejar, en los bytes en claro de la LAN,
 * la clave de credenciales ni los hashes de identidad. Quien solo ve ese tráfico no tiene
 * la clave privada del controlador: no puede recuperar un documento, un PIN ni una tarjeta
 * corta y hacer que el controlador abra la puerta.
 *
 * El controlador enrolado, que sí tiene su clave, sigue pudiendo aplicar la config y abrir.
 * Estas pruebas fallan mientras la clave y los hashes viajen en el JSON de
 * GET /edge/config/chunks sobre HTTP sin cifrar.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const net = require('net');
const https = require('https');
const k = require('./_hubkit');
const lanSign = require('../lib/lanSign');
const { DEVICE, createTestController } = require('../controller/_fixture');
const { hashCredential } = require('../../../functions/lib/accessEngine');
const build = require('../../../functions/lib/siteCompiler/build');

const DNI_DIGITS = 7;
const PIN_DIGITS = 4;
const CARD_DIGITS = 6;
const SPACES = { dni: DNI_DIGITS, pin: PIN_DIGITS, card: CARD_DIGITS };

function numericId(digits) {
  return String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');
}

function siteKey() {
  return crypto.randomBytes(32).toString('base64');
}

function doorsBody() {
  return {
    site: { id: 'principal', tz: 'America/Argentina/Buenos_Aires' },
    policy: {},
    doors: [{
      id: 'p1',
      name: 'Exterior',
      enabled: true,
      sides: ['in', 'out'],
      controllerId: DEVICE,
      unlockSec: 3,
      readers: [{ id: 'p1-in', side: 'in' }, { id: 'p1-out', side: 'out' }]
    }],
    schedules: [{ id: '24x7', always: true }],
    accessGroups: [{ id: 'grp_total', doors: '*', scheduleId: '24x7' }]
  };
}

/** Mismos cuerpos que compila la nube: secrets, bucket de la persona y pases. */
function bundle(key, ids) {
  const entry = build.buildPersonEntry({
    person: {
      id: 'per-lan',
      nombre: 'Ada Prueba',
      dni: ids.dni,
      active: true,
      accessLevels: ['grp_total'],
      credentials: [
        { type: 'pin', value: ids.pin },
        { type: 'card', value: ids.card }
      ]
    },
    key
  });
  const visit = build.buildPass({
    id: 'vis-lan',
    estado: 'autorizada',
    duracion: 'dia',
    fechaHoraEsperada: new Date(),
    nombreVisitante: 'Visita Prueba',
    dniVisitante: ids.visitor,
    allowedDoorIds: ['p1']
  }, { key });
  const chunk = build.chunkNameForPerson('per-lan');
  const bodies = {
    doors: doorsBody(),
    secrets: build.buildSecretsChunk(key),
    [chunk]: {
      bucket: Number(chunk.slice(3)),
      cardholders: [entry.cardholder]
    },
    passes: { passes: [visit.pass], revoked: visit.revoked ? [visit.revoked] : [] }
  };
  return bodies;
}

/** Cuerpos HTTP/1.1 de un flujo TCP (lo que ve quien mira la LAN, sin descifrar TLS). */
function httpBodies(buf) {
  const bodies = [];
  const sep = Buffer.from('\r\n\r\n');
  let i = 0;
  while (i + 5 < buf.length) {
    if (buf[i] !== 0x48 || buf[i + 1] !== 0x54 || buf[i + 2] !== 0x54 || buf[i + 3] !== 0x50) break; // "HTTP"
    const headerEnd = buf.indexOf(sep, i);
    if (headerEnd < 0) break;
    const header = buf.slice(i, headerEnd).toString('latin1');
    const m = header.match(/content-length:\s*(\d+)/i);
    if (!m) break;
    const start = headerEnd + sep.length;
    const len = Number(m[1]);
    if (start + len > buf.length) break;
    bodies.push(buf.slice(start, start + len).toString('utf8'));
    i = start + len;
  }
  return bodies;
}

function walk(obj, acc) {
  if (!obj || typeof obj !== 'object') return;
  if (typeof obj.credentialKey === 'string') acc.keys.add(obj.credentialKey);
  if (typeof obj.valueHash === 'string' && /^[0-9a-f]{64}$/i.test(obj.valueHash)) {
    acc.hashes.push({ type: typeof obj.type === 'string' ? obj.type : null, hash: obj.valueHash.toLowerCase() });
  }
  if (typeof obj.dniHash === 'string' && /^[0-9a-f]{64}$/i.test(obj.dniHash)) {
    acc.hashes.push({ type: 'dni', hash: obj.dniHash.toLowerCase() });
  }
  for (const value of Object.values(obj)) {
    if (typeof value === 'string') {
      if (/^[A-Za-z0-9+/_-]+=*$/.test(value) && value.length >= 40 && value.length <= 88) {
        const raw = Buffer.from(value, 'base64');
        if (raw.length === 32) acc.keys.add(value);
      }
    } else if (value && typeof value === 'object') walk(value, acc);
  }
}

/**
 * Recupera identificadores cortos a partir de los bytes en claro.
 * No recibe la clave ni los números: solo el tráfico y el largo de cada tipo
 * (documento, PIN, tarjeta), que es público.
 */
function recoverFromCleartext(buffers, spaces) {
  const acc = { keys: new Set(), hashes: [] };
  for (const buf of buffers) {
    for (const body of httpBodies(buf)) {
      try { walk(JSON.parse(body), acc); } catch (_) { /* no es JSON */ }
    }
  }
  const found = [];
  const seen = new Set();
  for (const key of acc.keys) {
    for (const [type, digits] of Object.entries(spaces)) {
      const wanted = new Set(acc.hashes.filter((h) => h.type === type || h.type === null).map((h) => h.hash));
      if (!wanted.size) continue;
      const limit = 10 ** digits;
      for (let n = 0; n < limit && wanted.size; n += 1) {
        const value = String(n).padStart(digits, '0');
        const hash = hashCredential(type, value, key);
        if (hash && wanted.has(hash)) {
          wanted.delete(hash);
          const tag = `${type}:${value}`;
          if (!seen.has(tag)) {
            seen.add(tag);
            found.push({ type, value });
          }
        }
      }
    }
  }
  return found;
}

function startTap(port) {
  const streams = [];
  const server = net.createServer((client) => {
    const parts = [];
    streams.push(parts);
    const upstream = net.connect(port, '127.0.0.1');
    const fail = () => { client.destroy(); upstream.destroy(); };
    upstream.on('data', (d) => { parts.push(Buffer.from(d)); if (!client.destroyed) client.write(d); });
    client.on('data', (d) => { if (!upstream.destroyed) upstream.write(d); });
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
    client.on('error', fail);
    upstream.on('error', fail);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      streams: () => streams.map((p) => Buffer.concat(p)),
      close: () => new Promise((r) => server.close(() => r()))
    }));
  });
}

async function present(controller, type, value) {
  return controller.handleCredential({
    type, value, doorId: 'p1', readerId: 'p1-in', side: 'in'
  });
}

describe('hub LAN: la config no revela credenciales a quien mira el tráfico', { skip: k.SKIP, timeout: 180000 }, () => {
  const dirs = [];
  let cloudKeys;
  let hubKeys;
  let ctlKeys;
  let cloud;
  let notifyCtl;
  let built;
  let tap;
  let session;
  let ids;
  let hubPort;

  before(async () => {
    cloudKeys = lanSign.generateKeyPair();
    hubKeys = lanSign.generateKeyPair();
    ctlKeys = lanSign.generateKeyPair();
    cloud = await k.startFakeCloud({ hubPublicKey: hubKeys.publicKeyPem, deviceId: 'hub-1' });
    notifyCtl = await k.startFakeController({
      deviceId: DEVICE, hubDeviceId: 'hub-1', hubPublicKey: hubKeys.publicKeyPem
    });
    const dir = k.tmpDir('lg-hub-clear-');
    dirs.push(dir);
    built = await k.buildHub({
      dir, cloud, cloudKeys, hubKeys, lan: false,
      extraConfig: { lan: { host: '0.0.0.0' } },
      controllers: [{ deviceId: DEVICE, publicKey: ctlKeys.publicKeyRaw, url: notifyCtl.url }]
    });
    const addr = await built.hub.listen(0, built.hub.config.lan.host);
    hubPort = addr.port;
    tap = await startTap(hubPort);
    ids = {
      dni: numericId(DNI_DIGITS),
      pin: numericId(PIN_DIGITS),
      card: numericId(CARD_DIGITS),
      visitor: numericId(DNI_DIGITS)
    };
  });

  after(async () => {
    if (session) await session.cleanup();
    if (tap) await tap.close();
    if (built) await built.hub.stop();
    if (cloud) await cloud.close();
    if (notifyCtl) await notifyCtl.close();
    dirs.forEach(k.rmDir);
  });

  it('el controlador enrolado abre con la config, y un observador del HTTP no', async () => {
    const scheme = built.hub.server instanceof https.Server ? 'https' : 'http';
    session = await createTestController({
      apply: false,
      interlock: false,
      cloud: cloudKeys,
      hubKeys,
      realHub: {
        url: `${scheme}://127.0.0.1:${tap.port}`,
        deviceId: 'hub-1',
        ctlKeys
      }
    });

    const publish = async (version, key) => {
      cloud.publish(version, bundle(key, ids), cloudKeys);
      await built.hub.headSource.pollNow();
      assert.equal(built.hub.configSync.lastResult.applied, true, built.hub.configSync.lastResult.reason);
      const synced = await session.controller.configSync.sync('test');
      assert.equal(synced.applied, true, synced.reason);
    };

    await publish(1, siteKey());
    assert.equal(typeof session.controller.configSync.credentialKey(), 'string');

    const employee = await present(session.controller, 'dni', ids.dni);
    assert.equal(employee.decision, 'grant', employee.reason);
    assert.equal(employee.relayConfirmed, true);

    const pin = await present(session.controller, 'pin', ids.pin);
    assert.equal(pin.decision, 'grant', pin.reason);
    const card = await present(session.controller, 'card', ids.card);
    assert.equal(card.decision, 'grant', card.reason);
    const visitor = await present(session.controller, 'dni', ids.visitor);
    assert.equal(visitor.decision, 'grant', visitor.reason);

    // Un cambio del chunk secrets vuelve a bajar la clave (reemplazo o rotación).
    await publish(2, siteKey());
    const again = await present(session.controller, 'dni', ids.dni);
    assert.equal(again.decision, 'grant', again.reason);

    const recovered = recoverFromCleartext(tap.streams(), SPACES);
    const opened = [];
    for (const hit of recovered) {
      const r = await present(session.controller, hit.type, hit.value);
      if (r.decision === 'grant') opened.push(hit.type);
    }
    assert.equal(opened.length, 0);
  });
});
