'use strict';

/**
 * El rol monitoreo (panel de puertas y libro, sin alarmas.ver ni alarmas.reconocer)
 * se publica al hub y hoy puede listar y cerrar alarmas de coacción, puerta forzada
 * y emergencia. Estas pruebas exigen el mismo corte que la nube: ver para listar,
 * reconocer para acusar o cerrar. Tienen que fallar mientras el hub acepte los
 * permisos de libro, altas, kiosco, apertura manual o citados.
 *
 * No cubre GET /api/live: el SSE avisa alarmas a cualquier operador con sesión,
 * sin mirar alarmas.ver. Tampoco cubre la copia en la nube (sites/.../alarms):
 * el ack del hub no la escribe.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('../../../../functions/node_modules/bcryptjs');
const { buildOperators } = require('../../../../functions/lib/siteCompiler/build');
const { DEFAULT_ROLE_PERMISSIONS } = require('../../../../functions/permissions');
const { hashBody } = require('../../lib/db/chunkStore');
const k = require('../_hubkit');

const PLACEHOLDER_PASSWORD = 'placeholder-password';

const OPEN_IDS = ['duress:p1', 'door_forced:p1', 'emergency:p1'];

function account(username, role, permissions) {
  return {
    id: username,
    username,
    role,
    active: true,
    password: null,
    passwordVersion: 1,
    permissions
  };
}

function api(base, path, { method = 'GET', token, body } = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  }).then(async (res) => {
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
    }
    return { status: res.status, data };
  });
}

function alarmRows(db) {
  return db.all('SELECT id, type, state, ack_by, ack_note FROM alarms ORDER BY id');
}

function ackEvents(db) {
  return db.all("SELECT type, payload_json FROM events WHERE type = 'alarm_ack' ORDER BY ts, id");
}

function insertAlarm(db, id, type, doorId) {
  const now = Date.now();
  db.run(
    'INSERT INTO alarms(id, type, door_id, state, first_ts, last_ts, count) VALUES (?,?,?,?,?,?,1)',
    id, type, doorId, 'active', now, now
  );
}

async function login(base, username) {
  const res = await api(base, '/api/auth/login', {
    method: 'POST',
    body: { username, password: PLACEHOLDER_PASSWORD }
  });
  assert.equal(res.status, 200, `${username} no pudo entrar al hub: ${res.status}`);
  assert.equal(typeof res.data.token, 'string');
  return res.data.token;
}

async function ack(base, token, id, body) {
  return api(base, `/api/guard/alarms/${encodeURIComponent(id)}/ack`, {
    method: 'POST',
    token,
    body
  });
}

describe('permisos de alarmas en el hub de planta', { skip: k.SKIP }, () => {
  const dirs = [];
  let built;
  let passwordHash;
  let tokens;

  before(async () => {
    passwordHash = bcrypt.hashSync(PLACEHOLDER_PASSWORD, 4);
    const users = [
      account('monitoreo', 'monitoreo', []),
      account('guardia', 'guardia', []),
      account('soloabrir', 'puesto', ['access.manual_open']),
      account('soloaltas', 'puesto', ['entries.create']),
      account('kiosco', 'puesto', ['guard.doors.panel', 'access.kiosk']),
      account('citados', 'puesto', ['guard.doors.panel', 'attendance.alerts.read']),
      account('libro', 'puesto', ['monitoring.doors.panel', 'entries.view']),
      account('panel', 'puesto', ['monitoring.doors.panel'])
    ];
    for (const user of users) user.password = passwordHash;

    const compiled = buildOperators(users, DEFAULT_ROLE_PERMISSIONS);
    const byName = Object.fromEntries(compiled.map((op) => [op.username, op]));
    assert.ok(byName.monitoreo, 'el compilador tiene que publicar al rol monitoreo');
    assert.equal(byName.monitoreo.role, 'monitoreo');
    assert.ok(byName.monitoreo.perms.includes('entries.create'));
    assert.ok(byName.monitoreo.perms.includes('entries.view'));
    assert.ok(byName.monitoreo.perms.includes('monitoring.doors.panel'));
    assert.equal(byName.monitoreo.perms.includes('alarmas.ver'), false);
    assert.equal(byName.monitoreo.perms.includes('alarmas.reconocer'), false);
    for (const name of ['guardia', 'soloabrir', 'soloaltas', 'kiosco', 'citados', 'libro', 'panel']) {
      assert.ok(byName[name], `el compilador no publicó a ${name}`);
    }
    assert.equal(compiled.some((op) => op.username === 'veedor'), false);

    const operators = compiled.concat([
      {
        username: 'veedor',
        hash: passwordHash,
        passwordVersion: 1,
        perms: ['alarmas.ver'],
        posts: [],
        role: 'consulta'
      },
      {
        username: 'reconoce',
        hash: passwordHash,
        passwordVersion: 1,
        perms: ['alarmas.reconocer'],
        posts: [],
        role: 'consulta'
      }
    ]);

    const hubKeys = k.generateKeyPair();
    const dir = k.tmpDir('lg-hub-alarm-authz-');
    dirs.push(dir);
    built = await k.buildHub({ dir, cloud: null, hubKeys, controllers: [] });
    const body = { operators };
    const applied = built.hub.edge.chunks.applyChunk('operators', body, {
      version: 1,
      configVersion: 1,
      expectedHash: hashBody(body)
    });
    assert.equal(applied.applied, true, JSON.stringify(applied));

    const db = built.hub.edge.db;
    insertAlarm(db, 'duress:p1', 'duress', 'p1');
    insertAlarm(db, 'door_forced:p1', 'door_forced', 'p1');
    insertAlarm(db, 'emergency:p1', 'emergency', 'p1');
    db.run(
      'INSERT INTO doors(id, json) VALUES (?, ?)',
      'p1',
      JSON.stringify({ id: 'p1', name: 'Portón', enabled: true })
    );

    tokens = {};
    for (const name of ['monitoreo', 'guardia', 'soloabrir', 'soloaltas', 'kiosco', 'citados', 'libro', 'panel', 'veedor', 'reconoce']) {
      tokens[name] = await login(built.url, name);
    }
  });

  after(async () => {
    if (built) await built.hub.stop();
    dirs.forEach(k.rmDir);
  });

  function snapshot() {
    const db = built.hub.edge.db;
    return { rows: alarmRows(db), acks: ackEvents(db) };
  }

  async function assertDenied(username, { list = true, live = true, ackId = 'duress:p1', closeId = 'door_forced:p1' } = {}) {
    const before = snapshot();
    const token = tokens[username];
    if (list) {
      const listed = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token });
      assert.equal(listed.status, 403, `${username} listó alarmas (${listed.status})`);
      assert.equal(JSON.stringify(listed.data).includes('duress'), false);
      assert.equal(JSON.stringify(listed.data).includes('door_forced'), false);
      assert.equal(JSON.stringify(listed.data).includes('emergency'), false);
    }
    if (live) {
      const liveRes = await api(built.url, '/api/guard/live-alerts', { token });
      assert.equal(liveRes.status, 403, `${username} leyó live-alerts (${liveRes.status})`);
      assert.equal(JSON.stringify(liveRes.data).includes('duress'), false);
    }
    const noted = await ack(built.url, token, ackId, { note: 'no corresponde' });
    assert.equal(noted.status, 403, `${username} reconoció ${ackId} (${noted.status})`);
    const closed = await ack(built.url, token, closeId, { note: 'la cierro', close: true });
    assert.equal(closed.status, 403, `${username} cerró ${closeId} (${closed.status})`);
    assert.deepEqual(snapshot(), before, `${username} dejó efecto en la alarma o en el journal`);

    const guard = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token: tokens.guardia });
    assert.equal(guard.status, 200, guard.data && guard.data.message);
    const ids = new Set((guard.data.alerts || []).map((a) => a.id));
    for (const id of OPEN_IDS) assert.equal(ids.has(id), true, `la consola ya no muestra ${id}`);
    const summary = built.hub.live.buildSummary();
    for (const id of OPEN_IDS) {
      assert.equal(summary.alarms.some((a) => a.id === id), true, `el resumen en vivo ya no tiene ${id}`);
    }
  }

  it('el monitoreo no lista ni baja coacción, puerta forzada ni emergencia', async () => {
    await assertDenied('monitoreo');
  });

  it('abrir, cargar, el libro, el kiosco o citados tampoco alcanzan', async () => {
    await assertDenied('soloabrir');
    await assertDenied('soloaltas');
    await assertDenied('libro');
    await assertDenied('kiosco');
    await assertDenied('citados');
    await assertDenied('panel');
  });

  it('alarmas.ver lista las tres y no alcanza para reconocer ni cerrar', async () => {
    const before = snapshot();
    const token = tokens.veedor;
    const listed = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token });
    assert.equal(listed.status, 200, listed.data && listed.data.message);
    const ids = new Set(listed.data.alerts.map((a) => a.id));
    for (const id of OPEN_IDS) {
      assert.equal(ids.has(id), true);
      const row = listed.data.alerts.find((a) => a.id === id);
      assert.equal(row.kind, 'alarm');
      assert.equal(row.acked, false);
    }
    const live = await api(built.url, '/api/guard/live-alerts', { token });
    assert.equal(live.status, 200, live.data && live.data.message);
    const liveIds = new Set(live.data.alerts.map((a) => a.id));
    for (const id of OPEN_IDS) assert.equal(liveIds.has(id), true);

    const noted = await ack(built.url, token, 'emergency:p1', { note: 'solo miré' });
    assert.equal(noted.status, 403, noted.data && noted.data.message);
    const closed = await ack(built.url, token, 'duress:p1', { note: 'la cierro', close: true });
    assert.equal(closed.status, 403, closed.data && closed.data.message);
    assert.deepEqual(snapshot(), before);
  });

  it('alarmas.reconocer no lista, y acusar o cerrar toca solo esa alarma', async () => {
    const db = built.hub.edge.db;
    insertAlarm(db, 'duress:p9', 'duress', 'p9');
    insertAlarm(db, 'door_forced:p9', 'door_forced', 'p9');
    insertAlarm(db, 'emergency:p9', 'emergency', 'p9');
    const token = tokens.reconoce;

    const listed = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token });
    assert.equal(listed.status, 403, `${listed.status}`);
    const live = await api(built.url, '/api/guard/live-alerts', { token });
    assert.equal(live.status, 403, `${live.status}`);

    const noted = await ack(built.url, token, 'duress:p9', { note: 'aviso recibido' });
    assert.equal(noted.status, 200, noted.data && noted.data.message);
    const closed = await ack(built.url, token, 'door_forced:p9', { note: 'puerta revisada', close: true });
    assert.equal(closed.status, 200, closed.data && closed.data.message);

    const duress = db.get('SELECT state, ack_by, ack_note FROM alarms WHERE id = ?', 'duress:p9');
    const forced = db.get('SELECT state, ack_by, ack_note FROM alarms WHERE id = ?', 'door_forced:p9');
    const emergency = db.get('SELECT state, ack_by, ack_note FROM alarms WHERE id = ?', 'emergency:p9');
    assert.equal(duress.ack_by, 'reconoce');
    assert.equal(duress.ack_note, 'aviso recibido');
    assert.equal(duress.state, 'active');
    assert.equal(forced.state, 'closed');
    assert.equal(forced.ack_by, 'reconoce');
    assert.equal(forced.ack_note, 'puerta revisada');
    assert.equal(emergency.state, 'active');
    assert.equal(emergency.ack_by, null);
    assert.equal(emergency.ack_note, null);

    const open = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token: tokens.guardia });
    const ids = new Set(open.data.alerts.map((a) => a.id));
    assert.equal(ids.has('duress:p9'), false);
    assert.equal(ids.has('door_forced:p9'), false);
    assert.equal(ids.has('emergency:p9'), true);
    for (const id of OPEN_IDS) assert.equal(ids.has(id), true);

    const summary = built.hub.live.buildSummary();
    assert.equal(summary.alarms.some((a) => a.id === 'duress:p9'), false);
    assert.equal(summary.alarms.some((a) => a.id === 'door_forced:p9'), false);
    assert.equal(summary.alarms.some((a) => a.id === 'emergency:p9'), true);

    const journal = ackEvents(db).map((row) => row.payload_json).join('\n');
    assert.match(journal, /duress:p9/);
    assert.match(journal, /door_forced:p9/);
    assert.equal(journal.includes('emergency:p9'), false);
    assert.match(journal, /reconoce/);
  });

  it('el guardia del rol sigue viendo y puede cerrar la suya', async () => {
    const db = built.hub.edge.db;
    insertAlarm(db, 'held:p2', 'held_open', 'p2');
    const token = tokens.guardia;
    const listed = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token });
    assert.equal(listed.status, 200);
    assert.equal(listed.data.alerts.some((a) => a.id === 'held:p2'), true);
    const closed = await ack(built.url, token, 'held:p2', { note: 'ya cerró', close: true });
    assert.equal(closed.status, 200, closed.data && closed.data.message);
    const again = await api(built.url, '/api/guard/alarms?status=open&limit=50', { token });
    assert.equal(again.data.alerts.some((a) => a.id === 'held:p2'), false);
    const row = db.get('SELECT state, ack_by FROM alarms WHERE id = ?', 'held:p2');
    assert.equal(row.state, 'closed');
    assert.equal(row.ack_by, 'guardia');
    for (const id of OPEN_IDS) {
      const kept = db.get('SELECT state, ack_by FROM alarms WHERE id = ?', id);
      assert.equal(kept.state, 'active');
      assert.equal(kept.ack_by, null);
    }
  });
});
