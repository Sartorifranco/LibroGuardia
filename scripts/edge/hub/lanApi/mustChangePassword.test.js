'use strict';

/**
 * El hub de planta copia mustChangePassword al chunk de operadores y después
 * lo ignora al entregar la sesión. Estas pruebas fallan mientras ese login
 * permita abrir una puerta o leer el libro. Pasan cuando no hay sesión usable
 * y el controlador no recibe la apertura.
 *
 * La contraseña de este archivo es un placeholder de prueba.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('../../../../functions/node_modules/bcryptjs');
const k = require('../_hubkit');
const { buildOperators } = require('../../../../functions/lib/siteCompiler/build');
const { ChunkStore } = require('../../lib/db/chunkStore');

const TEMP_PASSWORD = 'placeholder-temp-password';
const PERMS = ['access.manual_open', 'entries.view', 'puertas.estanco.forzar'];

function addDoor(db, door) {
  db.run('INSERT INTO doors(id, json) VALUES (?, ?)', door.id, JSON.stringify(door));
}

async function api(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  }
  return { status: res.status, data };
}

const denied = (status) => status === 401 || status === 403;

describe('mustChangePassword en el login del hub', { skip: k.SKIP, concurrency: 1 }, () => {
  const dirs = [];
  let ctl;
  let built;
  let hash;

  before(async () => {
    hash = bcrypt.hashSync(TEMP_PASSWORD, 4);
    const hubKeys = k.generateKeyPair();
    const ctlKeys = k.generateKeyPair();
    ctl = await k.startFakeController({
      deviceId: 'ctl-a',
      hubDeviceId: 'hub-1',
      hubPublicKey: hubKeys.publicKeyPem
    });
    const dir = k.tmpDir('lg-hub-must-change-');
    dirs.push(dir);
    built = await k.buildHub({
      dir,
      cloud: null,
      hubKeys,
      controllers: [{
        deviceId: 'ctl-a',
        publicKey: ctlKeys.publicKeyPem,
        url: ctl.url,
        doorIds: ['p1']
      }]
    });
    const db = built.hub.edge.db;
    const operators = buildOperators([
      {
        id: 'pendiente',
        username: 'pendiente',
        password: hash,
        active: true,
        role: 'guardia',
        permissions: PERMS,
        passwordVersion: 1,
        mustChangePassword: true
      },
      {
        id: 'aldia',
        username: 'aldia',
        password: hash,
        active: true,
        role: 'guardia',
        permissions: PERMS,
        passwordVersion: 1,
        mustChangePassword: false
      }
    ], {});
    const flagged = operators.find((op) => op.username === 'pendiente');
    assert.equal(flagged.mustChangePassword, true);
    const store = new ChunkStore(db, { role: 'hub', now: () => Date.now() });
    const applied = store.applyChunk('operators', { operators }, { version: 1, configVersion: 1 });
    assert.equal(applied.applied, true);
    addDoor(db, {
      id: 'p1',
      name: 'Portón',
      enabled: true,
      controllerId: 'ctl-a',
      sides: ['in', 'out'],
      unlockSec: 3
    });
    built.hub.controllers.markSeen('ctl-a');
  });

  after(async () => {
    if (built) await built.hub.stop();
    if (ctl) await ctl.close();
    dirs.forEach(k.rmDir);
  });

  it('un operador sin la marca entra y abre la puerta', async () => {
    const before = ctl.opens.length;
    const session = await api(built.url, '/api/auth/login', {
      method: 'POST',
      body: { username: 'aldia', password: TEMP_PASSWORD }
    });
    assert.equal(session.status, 200);
    assert.equal(session.data.user.mustChangePassword, false);
    const opened = await api(built.url, '/api/guard/open-door', {
      method: 'POST',
      token: session.data.token,
      body: { doorId: 'p1', reason: 'control' }
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    assert.equal(ctl.opens.length, before + 1);
    assert.equal(ctl.opens.at(-1).doorId, 'p1');
  });

  it('el operador marcado no recibe una sesión que abra puertas ni lea el libro', async () => {
    const before = ctl.opens.length;
    const session = await api(built.url, '/api/auth/login', {
      method: 'POST',
      body: { username: 'pendiente', password: TEMP_PASSWORD }
    });
    const token = session.data && session.data.token;
    if (token) {
      const opened = await api(built.url, '/api/guard/open-door', {
        method: 'POST',
        token,
        body: { doorId: 'p1', reason: 'visita' }
      });
      assert.equal(ctl.opens.length, before);
      assert.ok(denied(opened.status), `open ${opened.status}`);

      const doors = await api(built.url, '/api/guard/doors', { token });
      assert.ok(denied(doors.status), `doors ${doors.status}`);

      const book = await api(built.url, '/api/entries', { token });
      assert.ok(denied(book.status), `entries ${book.status}`);

      const me = await api(built.url, '/api/auth/me', { token });
      assert.ok(denied(me.status), `me ${me.status}`);
    } else {
      assert.ok(denied(session.status), `login ${session.status}`);
    }
    assert.equal(ctl.opens.length, before);
  });
});
