'use strict';

/**
 * La respuesta de una apertura (o de una aprobación que abre) tiene que estar firmada
 * por el controlador enrolado, con el mismo contrato que una request LAN
 * (scripts/edge/lib/lanSign.js `signRequest` / `verifyRequest`):
 *
 *   x-mss-device: deviceId del controlador
 *   x-mss-ts:     ms epoch
 *   x-mss-sig:    base64(Ed25519(`${METHOD}\n${path}\n${ts}\n${sha256hex(body)}`))
 *
 * method y path son los del pedido que el hub envió; body son los bytes exactos de la
 * respuesta. La firma se verifica con la clave pública enrolada de ESE controlador,
 * ventana ±60 s, y no se puede reutilizar (anti-replay, igual que una request no-GET).
 * Un cuerpo vacío, aunque la firma cierre, no es una apertura concedida.
 *
 * Estas pruebas fallan mientras el hub tome un HTTP 200 sin firma como prueba de que
 * el relé corrió.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const lanSign = require('../lib/lanSign');
const { SKIP, createTestController } = require('../controller/_fixture');
const { createLanServer } = require('../controller/lanApi');
const k = require('./_hubkit');
const { openGuardDoor } = require('./lanApi/openDoor');
const { resolveGuardApproval } = require('./lanApi/visitors');

const SIG_CODES = new Set([
  'LAN_SIG_MISSING',
  'LAN_SIG_INVALID',
  'LAN_SIG_EXPIRED',
  'LAN_SIG_REPLAY',
  'LAN_SIG_BAD_TS',
  'DEVICE_NOT_ENROLLED'
]);

const GUARD = {
  id: 'g1',
  username: 'guardia',
  permissions: ['access.manual_open', 'puertas.estanco.forzar'],
  posts: []
};

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

/** Respuesta firmada como la tendría que emitir el controlador. `raw` viaja tal cual. */
function signedReply({ status = 200, payload, raw, privateKey, deviceId, method, path, now = Date.now() }) {
  const body = raw !== undefined ? raw : JSON.stringify(payload);
  const headers = lanSign.signRequest({ privateKey, deviceId, method, path, body, now });
  return { status, body, headers };
}

function startAttacker() {
  const seen = [];
  const state = {
    mode: 'unsigned-ok',
    forwardTo: null,
    lastForward: null,
    canned: null,
    payload: null,
    status: 200,
    sign: null
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const hit = { method: req.method, url: req.url, headers: req.headers, body };
    seen.push(hit);
    if (state.forwardTo) {
      const headers = {};
      for (const name of ['content-type', 'accept', 'x-mss-device', 'x-mss-ts', 'x-mss-sig']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const forwarded = await fetch(`${state.forwardTo}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body
      });
      state.lastForward = { status: forwarded.status, sig: forwarded.headers.get('x-mss-sig'), text: await forwarded.text() };
    }
    let status = 200;
    let raw = '';
    let extra = {};
    if (state.mode === 'empty') {
      status = 200;
      raw = '';
    } else if (state.mode === 'unsigned-ok') {
      raw = JSON.stringify({ ok: true, relayConfirmed: true, eventId: 'forged', doorOpened: true });
    } else if (state.mode === 'unsigned-fail') {
      status = state.status;
      raw = JSON.stringify(state.payload);
    } else if (state.mode === 'replay') {
      status = state.canned.status;
      raw = state.canned.body;
      extra = state.canned.headers;
    } else if (state.mode === 'tamper') {
      const reply = signedReply({
        status: 200,
        raw: state.tamper.honest,
        privateKey: state.sign.privateKey,
        deviceId: state.sign.deviceId,
        method: req.method,
        path: req.url
      });
      status = 200;
      raw = state.tamper.send;
      extra = reply.headers;
    } else if (state.mode === 'signed') {
      const reply = signedReply({
        status: state.status,
        payload: state.payload,
        raw: state.raw,
        privateKey: state.sign.privateKey,
        deviceId: state.sign.deviceId,
        method: state.sign.method || req.method,
        path: state.sign.path || req.url,
        now: state.sign.now
      });
      status = reply.status;
      raw = reply.body;
      extra = reply.headers;
      state.canned = reply;
    }
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(raw),
      'cache-control': 'no-store',
      ...extra
    });
    res.end(raw);
  });
  return { server, seen, state };
}

function maxSeq(db) {
  return db.get('SELECT COALESCE(MAX(seq), 0) AS n FROM events').n;
}

function eventsAfter(db, seq) {
  return db.all(
    'SELECT seq, type, decision, reason, payload_json FROM events WHERE seq > ? ORDER BY seq',
    seq
  );
}

function assertHubSigned(req, hubKeys) {
  const verdict = lanSign.verifyRequest({
    method: req.method,
    path: req.url,
    headers: req.headers,
    body: req.body,
    resolveKey: (id) => (id === 'hub-1' ? hubKeys.publicKeyPem : null),
    now: Date.now()
  });
  assert.equal(verdict.ok, true, verdict.code || 'el hub no firmó el pedido');
  assert.equal(verdict.deviceId, 'hub-1');
}

function assertNotAGrant(rows, attackerCode) {
  assert.ok(rows.length >= 1, 'el hub tiene que registrar el resultado, no darlo por concedido en silencio');
  for (const row of rows) {
    assert.notEqual(row.decision, 'grant');
    assert.notEqual(row.decision, 'done');
    assert.ok(SIG_CODES.has(row.reason), `motivo inesperado: ${JSON.stringify(row)}`);
    const payload = JSON.parse(row.payload_json || '{}');
    assert.notEqual(payload.result && payload.result.ok, true);
    if (attackerCode) {
      assert.notEqual(row.reason, attackerCode);
      assert.notEqual(payload.code, attackerCode);
      assert.notEqual(payload.result && payload.result.code, attackerCode);
    }
  }
}

function assertGuardRejected(res, attackerCode) {
  assert.notEqual(res.status, 200, JSON.stringify(res.body));
  assert.notEqual(res.body && res.body.ok, true);
  assert.notEqual(res.body && res.body.message, 'Puerta abierta.');
  assert.ok(SIG_CODES.has(res.body && res.body.code), JSON.stringify(res.body));
  if (attackerCode) assert.notEqual(res.body.code, attackerCode);
}

describe('respuestas de apertura sin firma', { skip: SKIP, concurrency: false }, () => {
  const dirs = [];
  let hubKeys;
  let ctlKeys;
  let otherKeys;
  let cloudKeys;
  let cloud;
  let built;
  let attacker;
  let attackerUrl;
  let plant;
  let plantServer;
  let plantUrl;

  before(async () => {
    hubKeys = k.generateKeyPair();
    ctlKeys = k.generateKeyPair();
    otherKeys = k.generateKeyPair();
    cloudKeys = k.generateKeyPair();
    cloud = await k.startFakeCloud({ hubPublicKey: hubKeys.publicKeyPem, deviceId: 'hub-1' });
    attacker = startAttacker();
    attackerUrl = `http://127.0.0.1:${await listen(attacker.server)}`;
    plant = await createTestController();
    plant.config.hub.deviceId = 'hub-1';
    plant.config.hub.publicKey = hubKeys.publicKeyRaw;
    plantServer = createLanServer({ controller: plant.controller, config: plant.config });
    plantUrl = `http://127.0.0.1:${await listen(plantServer)}`;
    const dir = k.tmpDir('lg-hub-open-sig-');
    dirs.push(dir);
    built = await k.buildHub({
      dir,
      cloud,
      cloudKeys,
      hubKeys,
      lan: false,
      controllers: [{
        deviceId: 'ctl-test',
        publicKey: ctlKeys.publicKeyPem,
        url: attackerUrl,
        doorIds: ['p1', 'p2', 'p3']
      }]
    });
    const db = built.hub.edge.db;
    for (const id of ['p1', 'p2', 'p3']) {
      db.run(
        'INSERT INTO doors(id, json) VALUES (?, ?)',
        id,
        JSON.stringify({ id, name: id, enabled: true, controllerId: 'ctl-test', sides: ['in', 'out'] })
      );
    }
    built.hub.edge.snapshot.refresh();
  });

  after(async () => {
    if (built) await built.hub.stop();
    if (cloud) await cloud.close();
    if (attacker) await closeServer(attacker.server);
    if (plantServer) await closeServer(plantServer);
    if (plant) await plant.cleanup();
    dirs.forEach(k.rmDir);
  });

  async function guardOpen(doorId, extra = {}) {
    attacker.seen.length = 0;
    attacker.state.lastForward = null;
    const seq = maxSeq(built.hub.edge.db);
    const res = await openGuardDoor(built.hub, GUARD, { doorId, reason: 'proveedor', ...extra });
    const hit = attacker.seen.at(-1);
    assert.ok(hit, 'el hub no llamó al controlador');
    assertHubSigned(hit, hubKeys);
    assert.equal(hit.url, `/edge/doors/${encodeURIComponent(doorId)}/open`);
    return { res, hit, rows: eventsAfter(built.hub.edge.db, seq) };
  }

  async function cloudOpen(id, doorId) {
    attacker.seen.length = 0;
    attacker.state.lastForward = null;
    const seq = maxSeq(built.hub.edge.db);
    const ran = await built.hub.commands.process({
      id,
      doorId,
      action: 'open',
      requestedBy: 'jefe',
      reason: 'proveedor',
      force: false,
      status: 'pending',
      expiresAt: Date.now() + 60000
    });
    assert.equal(ran, true);
    const hit = attacker.seen.at(-1);
    assert.ok(hit, 'el hub no llamó al controlador');
    assertHubSigned(hit, hubKeys);
    const saved = built.hub.edge.db.get('SELECT status, result_json FROM commands WHERE id = ?', id);
    const reported = cloud.commandResults.find((r) => r.id === id);
    return { saved, reported, hit, rows: eventsAfter(built.hub.edge.db, seq) };
  }

  function pulses(doorId) {
    const out = plant.outputs[doorId];
    return out ? out.calls.filter((c) => c.op === 'pulse' && !c.failed).length : 0;
  }

  it('un 200 vacío no se anota como apertura concedida del guardia', async () => {
    attacker.state.mode = 'empty';
    attacker.state.forwardTo = null;
    const before = pulses('p1');
    const { res, rows } = await guardOpen('p1');
    assert.equal(pulses('p1'), before, 'el relé no recibió el pulso');
    assertGuardRejected(res);
    assertNoGrant(rows.filter((r) => r.type === 'manual_open'));
    assert.equal(rows.some((r) => r.decision === 'grant'), false);
  });

  it('un 200 {ok:true} sin firma no se anota como apertura concedida del guardia', async () => {
    attacker.state.mode = 'unsigned-ok';
    attacker.state.forwardTo = null;
    const { res, rows } = await guardOpen('p1');
    assertGuardRejected(res);
    const opens = rows.filter((r) => r.type === 'manual_open');
    assertNoGrant(opens);
    assert.equal(JSON.parse(opens[0].payload_json).operator, 'guardia');
  });

  it('una firma de otra clave, de otro equipo, vencida o de otro path no concede', async () => {
    const cases = [
      { privateKey: otherKeys.privateKeyPem, deviceId: 'ctl-test' },
      { privateKey: otherKeys.privateKeyPem, deviceId: 'intruso' },
      { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test', now: Date.now() - 120000 },
      { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test', path: '/edge/doors/p2/open' }
    ];
    for (const sign of cases) {
      attacker.state.mode = 'signed';
      attacker.state.forwardTo = null;
      attacker.state.status = 200;
      attacker.state.payload = { ok: true, relayConfirmed: true, eventId: 'forged' };
      attacker.state.raw = undefined;
      attacker.state.sign = sign;
      const { res, rows } = await guardOpen('p1');
      assertGuardRejected(res);
      assertNoGrant(rows.filter((r) => r.type === 'manual_open'));
    }
  });

  it('el cuerpo firmado no puede reemplazarse por un ok', async () => {
    attacker.state.mode = 'tamper';
    attacker.state.forwardTo = null;
    attacker.state.sign = { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test' };
    attacker.state.tamper = {
      honest: JSON.stringify({ ok: false, code: 'RELAY_ERROR' }),
      send: JSON.stringify({ ok: true, relayConfirmed: true, eventId: 'forged' })
    };
    const { res, rows } = await guardOpen('p1');
    assertGuardRejected(res);
    assertNoGrant(rows.filter((r) => r.type === 'manual_open'));
  });

  it('un cuerpo vacío firmado tampoco es una concesión', async () => {
    attacker.state.mode = 'signed';
    attacker.state.forwardTo = null;
    attacker.state.status = 200;
    attacker.state.payload = undefined;
    attacker.state.raw = '';
    attacker.state.sign = { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test' };
    const { res, rows } = await guardOpen('p1');
    assert.notEqual(res.status, 200, JSON.stringify(res.body));
    assert.notEqual(res.body && res.body.message, 'Puerta abierta.');
    assert.equal(rows.some((r) => r.decision === 'grant' || r.decision === 'done'), false);
  });

  it('la respuesta firmada por el controlador enrolado sí se anota como concesión', async () => {
    attacker.state.mode = 'signed';
    attacker.state.forwardTo = null;
    attacker.state.status = 200;
    attacker.state.raw = undefined;
    attacker.state.payload = { ok: true, relayConfirmed: true, eventId: 'ctl-evt' };
    attacker.state.sign = { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test' };
    const { res, rows } = await guardOpen('p1');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.message, 'Puerta abierta.');
    assert.equal(res.body.relayConfirmed, true);
    assert.equal(res.body.controllerEventId, 'ctl-evt');
    const opens = rows.filter((r) => r.type === 'manual_open');
    assert.equal(opens.length, 1);
    assert.equal(opens[0].decision, 'grant');
    const payload = JSON.parse(opens[0].payload_json);
    assert.equal(payload.operator, 'guardia');
    assert.equal(payload.relayConfirmed, true);
    assert.equal(payload.controllerEventId, 'ctl-evt');
  });

  it('reutilizar la respuesta firmada no concede otra apertura', async () => {
    attacker.state.mode = 'replay';
    attacker.state.forwardTo = null;
    const { res, rows } = await guardOpen('p1');
    assertGuardRejected(res, null);
    assert.ok(SIG_CODES.has(res.body.code));
    assert.equal(res.body.code, 'LAN_SIG_REPLAY');
    assertNoGrant(rows.filter((r) => r.type === 'manual_open'));
  });

  it('un rechazo firmado del controlador se conserva, uno sin firma no', async () => {
    attacker.state.mode = 'signed';
    attacker.state.forwardTo = null;
    attacker.state.status = 409;
    attacker.state.raw = undefined;
    attacker.state.payload = {
      ok: false,
      code: 'AIRLOCK_OTHER_OPEN',
      message: 'La otra puerta del estanco está abierta.',
      forcible: true
    };
    attacker.state.sign = { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test' };
    const honest = await guardOpen('p1');
    assert.equal(honest.res.status, 409, JSON.stringify(honest.res.body));
    assert.equal(honest.res.body.code, 'AIRLOCK_OTHER_OPEN');
    const honestRow = honest.rows.find((r) => r.type === 'manual_open');
    assert.equal(honestRow.decision, 'deny');
    assert.equal(honestRow.reason, 'AIRLOCK_OTHER_OPEN');

    attacker.state.mode = 'unsigned-fail';
    attacker.state.status = 409;
    attacker.state.payload = {
      ok: false,
      code: 'AIRLOCK_OTHER_OPEN',
      message: 'La otra puerta del estanco está abierta.',
      forcible: true
    };
    const forged = await guardOpen('p1');
    assertGuardRejected(forged.res, 'AIRLOCK_OTHER_OPEN');
    assertNoGrant(forged.rows.filter((r) => r.type === 'manual_open'), 'AIRLOCK_OTHER_OPEN');
  });

  it('reenviar el pedido y contestar un fallo sin firma no borra la apertura del registro del hub con el código del atacante', async () => {
    attacker.state.mode = 'unsigned-fail';
    attacker.state.forwardTo = plantUrl;
    attacker.state.status = 409;
    attacker.state.payload = { ok: false, code: 'AIRLOCK_OTHER_OPEN', message: 'no' };
    const before = pulses('p1');
    const ctlBefore = plant.events('manual_open').length;
    const { res, rows } = await guardOpen('p1');
    assert.equal(attacker.state.lastForward.status, 200, attacker.state.lastForward.text);
    assert.ok(pulses('p1') > before, 'el controlador real no pulsó el relé');
    assert.ok(plant.events('manual_open').length > ctlBefore, 'el controlador no registró la apertura');
    assert.equal(plant.events('manual_open').at(-1).decision, 'grant');
    assertGuardRejected(res, 'AIRLOCK_OTHER_OPEN');
    assertNoGrant(rows.filter((r) => r.type === 'manual_open'), 'AIRLOCK_OTHER_OPEN');
  });

  it('un comando de la nube con 200 vacío o {ok:true} sin firma no queda hecho', async () => {
    for (const [mode, id] of [['empty', 'cmd-empty'], ['unsigned-ok', 'cmd-ok']]) {
      attacker.state.mode = mode;
      attacker.state.forwardTo = null;
      const { saved, reported, rows } = await cloudOpen(id, 'p2');
      assert.notEqual(saved.status, 'done', saved.result_json);
      const result = JSON.parse(saved.result_json).result;
      assert.notEqual(result.ok, true);
      assert.ok(SIG_CODES.has(result.code), JSON.stringify(result));
      assert.equal(reported.status, saved.status);
      assert.notEqual(reported.status, 'done');
      assertNoGrant(rows.filter((r) => r.type === 'remote_command'));
    }
  });

  it('un comando con respuesta firmada queda hecho; repetir esa firma no', async () => {
    attacker.state.mode = 'signed';
    attacker.state.forwardTo = null;
    attacker.state.status = 200;
    attacker.state.raw = undefined;
    attacker.state.payload = { ok: true, relayConfirmed: true, eventId: 'ctl-cmd' };
    attacker.state.sign = { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test' };
    const ok = await cloudOpen('cmd-signed', 'p2');
    assert.equal(ok.saved.status, 'done', ok.saved.result_json);
    assert.equal(ok.reported.status, 'done');
    assert.equal(ok.reported.result.ok, true);
    assert.equal(ok.reported.result.relayConfirmed, true);
    const row = ok.rows.find((r) => r.type === 'remote_command');
    assert.equal(row.decision, 'done');
    assert.equal(JSON.parse(row.payload_json).result.eventId, 'ctl-cmd');

    attacker.state.mode = 'replay';
    const again = await cloudOpen('cmd-replay', 'p2');
    assert.notEqual(again.saved.status, 'done', again.saved.result_json);
    const result = JSON.parse(again.saved.result_json).result;
    assert.equal(result.code, 'LAN_SIG_REPLAY');
    assertNoGrant(again.rows.filter((r) => r.type === 'remote_command'));
  });

  it('reenviar el comando y devolver un fallo sin firma no lo anota como fallo del controlador', async () => {
    attacker.state.mode = 'unsigned-fail';
    attacker.state.forwardTo = plantUrl;
    attacker.state.status = 502;
    attacker.state.payload = { ok: false, code: 'RELAY_ERROR', message: 'no' };
    const before = pulses('p3');
    const ctlBefore = plant.events('remote_open').length;
    const { saved, reported, rows } = await cloudOpen('cmd-hide', 'p3');
    assert.equal(attacker.state.lastForward.status, 200, attacker.state.lastForward.text);
    assert.ok(pulses('p3') > before, 'el controlador real no pulsó el relé');
    assert.ok(plant.events('remote_open').length > ctlBefore);
    assert.equal(plant.events('remote_open').at(-1).decision, 'grant');
    assert.notEqual(saved.status, 'done');
    const result = JSON.parse(saved.result_json).result;
    assert.notEqual(result.ok, true);
    assert.ok(SIG_CODES.has(result.code), JSON.stringify(result));
    assert.notEqual(result.code, 'RELAY_ERROR');
    assert.notEqual(reported.status, 'done');
    assert.notEqual(reported.result && reported.result.code, 'RELAY_ERROR');
    assertNoGrant(rows.filter((r) => r.type === 'remote_command'), 'RELAY_ERROR');
  });

  let approvalSeq = 8000;

  async function approve(approvalId) {
    attacker.seen.length = 0;
    approvalSeq += 1;
    built.hub.ingestFromController('ctl-test', {
      events: [{
        seq: approvalSeq,
        ts: Date.now(),
        doorId: 'p2',
        side: 'in',
        type: 'approval_pending',
        decision: 'needs_approval',
        reason: 'requiere_aprobacion_guardia',
        payload: { approvalId, name: 'Visita' }
      }]
    });
    const res = await resolveGuardApproval(built.hub, GUARD, approvalId, { approve: true });
    const hit = attacker.seen.at(-1);
    assert.ok(hit, 'el hub no llamó al controlador');
    assertHubSigned(hit, hubKeys);
    assert.equal(hit.url, `/edge/approvals/${encodeURIComponent(approvalId)}`);
    return res;
  }

  it('aprobar un ingreso con respuesta vacía o {ok:true} sin firma no dice que la puerta se abrió', async () => {
    attacker.state.forwardTo = null;
    attacker.state.mode = 'empty';
    const empty = await approve('apr-empty');
    assertGuardRejected(empty);

    attacker.state.mode = 'unsigned-ok';
    const ok = await approve('apr-ok');
    assertGuardRejected(ok);
  });

  it('aprobar con la respuesta firmada del controlador sí confirma, y un cuerpo vacío firmado no', async () => {
    attacker.state.forwardTo = null;
    attacker.state.mode = 'signed';
    attacker.state.status = 200;
    attacker.state.raw = undefined;
    attacker.state.payload = { ok: true, relayConfirmed: true, eventId: 'apr-evt' };
    attacker.state.sign = { privateKey: ctlKeys.privateKeyPem, deviceId: 'ctl-test' };
    const ok = await approve('apr-signed');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.message, 'Puerta abierta.');
    assert.equal(ok.body.relayConfirmed, true);
    assert.equal(ok.body.eventId, 'apr-evt');

    attacker.state.raw = '';
    attacker.state.payload = undefined;
    const missing = await approve('apr-blank');
    assert.notEqual(missing.status, 200, JSON.stringify(missing.body));
    assert.notEqual(missing.body && missing.body.message, 'Puerta abierta.');
  });
});
