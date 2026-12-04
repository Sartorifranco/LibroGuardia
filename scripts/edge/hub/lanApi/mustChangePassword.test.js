'use strict';

/**
 * La bandera mustChangePassword llega en el chunk operators (la compila la nube)
 * y el hub la devuelve al navegador, pero el login igual firma un token y las
 * rutas de guardia lo aceptan. El cambio de contraseña del hub no corre: responde
 * que hay que esperar a internet y no toca el hash ni la bandera.
 *
 * Estos tests fijan el comportamiento seguro: con la bandera prendida no hay
 * sesión de guardia. Fallan mientras el hub firme o acepte esa sesión.
 * Un operador sin la bandera sigue entrando y abriendo.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('../../../../functions/node_modules/bcryptjs');
const { buildOperators } = require('../../../../functions/lib/siteCompiler/build');
const k = require('../_hubkit');
const { loadOperator } = require('./operators');
const { signOperatorToken } = require('./jwt');

const PLACEHOLDER = 'placeholder-temp-password';
const PERMS = ['access.manual_open', 'entries.view', 'puertas.estanco.forzar'];
const TEMP = 'guardia.temporal';
const READY = 'guardia.al.dia';

function refused(status) {
  return status === 401 || status === 403;
}

function operatorRecords(hash, readyMustChange) {
  return buildOperators([
    {
      id: TEMP,
      username: TEMP,
      password: hash,
      role: 'guardia',
      active: true,
      mustChangePassword: true,
      passwordVersion: 1,
      nombre: 'Guardia temporal'
    },
    {
      id: READY,
      username: READY,
      password: hash,
      role: 'guardia',
      active: true,
      mustChangePassword: readyMustChange === true,
      passwordVersion: 1,
      nombre: 'Guardia al dia'
    }
  ], { guardia: PERMS });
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

describe('mustChangePassword en la API LAN del hub', { skip: k.SKIP, concurrency: false }, () => {
  const dirs = [];
  let hubKeys;
  let ctlKeys;
  let ctl;
  let built;
  let hash;
  let chunkVersion;

  function publish(readyMustChange) {
    chunkVersion += 1;
    const body = { operators: operatorRecords(hash, readyMustChange) };
    const result = built.hub.edge.chunks.applyChunk('operators', body, {
      version: chunkVersion,
      configVersion: chunkVersion
    });
    assert.equal(result.applied, true, JSON.stringify(result));
    const temp = loadOperator(built.hub.edge.db, TEMP);
    const ready = loadOperator(built.hub.edge.db, READY);
    assert.equal(temp.mustChangePassword, true);
    assert.equal(temp.passwordVersion, 1);
    assert.ok(temp.permissions.includes('access.manual_open'));
    assert.equal(ready.mustChangePassword, readyMustChange === true);
    assert.equal(ready.passwordVersion, 1);
    return { temp, ready };
  }

  function sessionFor(username) {
    const op = loadOperator(built.hub.edge.db, username);
    assert.ok(op);
    return signOperatorToken(built.hub.edge.db, op, built.hub.now());
  }

  before(async () => {
    hash = bcrypt.hashSync(PLACEHOLDER, 4);
    hubKeys = k.generateKeyPair();
    ctlKeys = k.generateKeyPair();
    ctl = await k.startFakeController({ deviceId: 'ctl-a', hubDeviceId: 'hub-1', hubPublicKey: hubKeys.publicKeyPem });
    const dir = k.tmpDir('lg-hub-must-change-');
    dirs.push(dir);
    built = await k.buildHub({
      dir,
      cloud: null,
      hubKeys,
      controllers: [{ deviceId: 'ctl-a', publicKey: ctlKeys.publicKeyPem, url: ctl.url, doorIds: ['p1'] }]
    });
    chunkVersion = 0;
    publish(false);
    built.hub.edge.db.run(
      'INSERT INTO doors(id, json) VALUES (?, ?)',
      'p1',
      JSON.stringify({ id: 'p1', name: 'Portón', enabled: true, controllerId: 'ctl-a', sides: ['in', 'out'] })
    );
    const now = Date.now();
    built.hub.edge.db.run(
      'INSERT INTO alarms(id, type, door_id, state, first_ts, last_ts, count) VALUES (?,?,?,?,?,?,1)',
      'door_forced:p1', 'door_forced', 'p1', 'active', now, now
    );
    built.hub.controllers.markSeen('ctl-a');
  });

  after(async () => {
    if (built) await built.hub.stop();
    if (ctl) await ctl.close();
    dirs.forEach(k.rmDir);
  });

  it('un operador sin la bandera entra y abre la puerta', async () => {
    const opens = ctl.opens.length;
    const login = await api(built.url, '/api/auth/login', {
      method: 'POST',
      body: { username: READY, password: PLACEHOLDER }
    });
    assert.equal(login.status, 200);
    assert.equal(typeof login.data.token, 'string');
    assert.equal(login.data.user.mustChangePassword, false);
    const opened = await api(built.url, '/api/guard/open-door', {
      method: 'POST',
      token: login.data.token,
      body: { doorId: 'p1', reason: 'ronda' }
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.data.ok, true);
    assert.equal(ctl.opens.length, opens + 1);
    assert.equal(ctl.opens.at(-1).doorId, 'p1');
    assert.equal(ctl.opens.at(-1).requestedBy.username, READY);
  });

  it('el login con mustChangePassword no deja una sesión que abra la puerta', async () => {
    const opens = ctl.opens.length;
    const grantsBefore = built.hub.edge.db.get(
      "SELECT COUNT(*) AS n FROM events WHERE type = 'manual_open' AND decision = 'grant'"
    ).n;
    const login = await api(built.url, '/api/auth/login', {
      method: 'POST',
      body: { username: TEMP, password: PLACEHOLDER }
    });
    const token = login.data && login.data.token;
    if (token) {
      const opened = await api(built.url, '/api/guard/open-door', {
        method: 'POST',
        token,
        body: { doorId: 'p1', reason: 'bootstrap' }
      });
      assert.ok(refused(opened.status), `open-door respondió ${opened.status}`);
    } else {
      assert.ok(refused(login.status), `login respondió ${login.status}`);
      assert.equal(token, undefined);
    }
    assert.equal(ctl.opens.length, opens);
    const grantsAfter = built.hub.edge.db.get(
      "SELECT COUNT(*) AS n FROM events WHERE type = 'manual_open' AND decision = 'grant'"
    ).n;
    assert.equal(grantsAfter, grantsBefore);
    const op = loadOperator(built.hub.edge.db, TEMP);
    assert.equal(op.mustChangePassword, true);
    assert.equal(op.hash, hash);
  });

  it('el mismo token que firma el login no autoriza el resto de la API de guardia', async () => {
    const token = sessionFor(TEMP);
    const opens = ctl.opens.length;
    const approvals = ctl.approvals.length;
    const alarmBefore = built.hub.edge.db.get(
      'SELECT state, ack_by FROM alarms WHERE id = ?',
      'door_forced:p1'
    );

    const me = await api(built.url, '/api/auth/me', { token });
    assert.ok(refused(me.status), `me ${me.status}`);

    const doors = await api(built.url, '/api/guard/doors', { token });
    assert.ok(refused(doors.status), `doors ${doors.status}`);

    const opened = await api(built.url, '/api/guard/open-door', {
      method: 'POST',
      token,
      body: { doorId: 'p1', reason: 'directo' }
    });
    assert.ok(refused(opened.status), `open-door ${opened.status}`);
    assert.equal(ctl.opens.length, opens);

    const forced = await api(built.url, '/api/guard/open-door', {
      method: 'POST',
      token,
      body: { doorId: 'p1', forceAirlock: true, forceReason: 'motivo de prueba' }
    });
    assert.ok(refused(forced.status), `open-door forzado ${forced.status}`);
    assert.equal(ctl.opens.length, opens);

    const entries = await api(built.url, '/api/entries', { token });
    assert.ok(refused(entries.status), `entries ${entries.status}`);

    const alarms = await api(built.url, '/api/guard/alarms', { token });
    assert.ok(refused(alarms.status), `alarms ${alarms.status}`);

    const liveAlerts = await api(built.url, '/api/guard/live-alerts', { token });
    assert.ok(refused(liveAlerts.status), `live-alerts ${liveAlerts.status}`);

    const ack = await api(built.url, '/api/guard/alarms/door_forced%3Ap1/ack', {
      method: 'POST',
      token,
      body: { note: 'visto en ronda', close: true }
    });
    assert.ok(refused(ack.status), `ack ${ack.status}`);
    const alarmAfter = built.hub.edge.db.get(
      'SELECT state, ack_by FROM alarms WHERE id = ?',
      'door_forced:p1'
    );
    assert.equal(alarmAfter.state, alarmBefore.state);
    assert.equal(alarmAfter.ack_by, alarmBefore.ack_by);

    const t = Date.now();
    built.hub.ingestFromController('ctl-a', {
      events: [{
        seq: 9001,
        ts: t,
        doorId: 'p1',
        side: 'in',
        type: 'approval_pending',
        decision: 'needs_approval',
        reason: 'requiere_aprobacion_guardia',
        payload: { name: 'Visita Temporal', approvalId: 'apr-must-change' }
      }]
    });
    const list = await api(built.url, '/api/guard/approvals', { token });
    assert.ok(refused(list.status), `approvals ${list.status}`);
    const resolve = await api(built.url, '/api/guard/approvals/apr-must-change', {
      method: 'POST',
      token,
      body: { approve: true }
    });
    assert.ok(refused(resolve.status), `resolve ${resolve.status}`);
    assert.equal(ctl.approvals.length, approvals);

    const ac = new AbortController();
    const live = await fetch(`${built.url}/api/live?token=${encodeURIComponent(token)}`, { signal: ac.signal });
    ac.abort();
    assert.ok(refused(live.status), `live ${live.status}`);
  });

  it('cambiar la contraseña no borra la bandera ni habilita la puerta', async () => {
    const token = sessionFor(TEMP);
    const opens = ctl.opens.length;
    const before = loadOperator(built.hub.edge.db, TEMP);
    const changed = await api(built.url, '/api/auth/change-password', {
      method: 'POST',
      token,
      body: { currentPassword: PLACEHOLDER, newPassword: 'placeholder-new-password' }
    });
    assert.notEqual(changed.status, 200);
    assert.ok(changed.status === 401 || changed.status === 403 || changed.status === 501);
    const after = loadOperator(built.hub.edge.db, TEMP);
    assert.equal(after.hash, before.hash);
    assert.equal(after.passwordVersion, before.passwordVersion);
    assert.equal(after.mustChangePassword, true);
    const opened = await api(built.url, '/api/guard/open-door', {
      method: 'POST',
      token,
      body: { doorId: 'p1', reason: 'despues-del-cambio' }
    });
    assert.ok(refused(opened.status), `open-door ${opened.status}`);
    assert.equal(ctl.opens.length, opens);
  });

  it('una sesión de cuando la bandera estaba apagada muere al prenderla, aunque passwordVersion no cambie', async () => {
    publish(false);
    const login = await api(built.url, '/api/auth/login', {
      method: 'POST',
      body: { username: READY, password: PLACEHOLDER }
    });
    assert.equal(login.status, 200);
    const token = login.data.token;
    publish(true);
    const op = loadOperator(built.hub.edge.db, READY);
    assert.equal(op.mustChangePassword, true);
    assert.equal(op.passwordVersion, 1);
    assert.equal(op.hash, hash);
    const opens = ctl.opens.length;
    const opened = await api(built.url, '/api/guard/open-door', {
      method: 'POST',
      token,
      body: { doorId: 'p1', reason: 'bandera-nueva' }
    });
    assert.ok(refused(opened.status), `open-door ${opened.status}`);
    assert.equal(ctl.opens.length, opens);
    const me = await api(built.url, '/api/auth/me', { token });
    assert.ok(refused(me.status), `me ${me.status}`);
  });
});
