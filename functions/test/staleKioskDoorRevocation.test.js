/**
 * La lista de puertas de una estación se cachea 60 s en el proceso.
 * Guardar el lector borra esa caché solo en el proceso que atendió el guardado.
 * Estos tests simulan el otro proceso: la base ya tiene el vínculo nuevo y
 * esta instancia sigue con la lista vieja. Tienen que fallar mientras el
 * reclamo o la carga offline usen esa lista.
 *
 * Sesión kiosk: mover la puerta no rota la contraseña ni borra el usuario
 * (updateLector). El middleware de auth queda sustituido por esa sesión.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const firestorePath = require.resolve('../firestore');
const authPath = require.resolve('../middleware/auth');

const USERNAME = 'kiosk.p1';
const OLD_DOOR = 'puerta-vieja';
const NEW_DOOR = 'puerta-nueva';
const OLD_RELAY = 'PLACEHOLDER_OLD_RELAY';
const NEW_RELAY = 'PLACEHOLDER_NEW_RELAY';
const NOW_MS = Date.parse('2026-07-21T15:00:00.000Z');
const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000;

const lectores = [];
const queue = [];
const entries = [];

const mentions = (value, needle) => {
  if (value == null) return false;
  if (typeof value === 'string') return value.includes(needle);
  if (typeof value !== 'object') return false;
  return Object.values(value).some((item) => mentions(item, needle));
};

const rowRef = (table, id) => ({
  id,
  async get() {
    const row = table.find((item) => item.id === id);
    return {
      exists: Boolean(row),
      id,
      ref: this,
      data: () => (row ? { ...row } : undefined)
    };
  },
  async set(data, opts = {}) {
    let row = table.find((item) => item.id === id);
    if (!row) {
      row = { id };
      table.push(row);
    }
    if (opts.merge) {
      Object.assign(row, data);
      return;
    }
    Object.keys(row).forEach((key) => {
      if (key !== 'id') delete row[key];
    });
    Object.assign(row, data);
  },
  async delete() {
    const idx = table.findIndex((item) => item.id === id);
    if (idx >= 0) table.splice(idx, 1);
  }
});

const query = (table, filters) => ({
  where(field, op, value) {
    return query(table, [...filters, { field, op, value }]);
  },
  limit() {
    return query(table, filters);
  },
  orderBy() {
    return query(table, filters);
  },
  doc(id) {
    return rowRef(table, id);
  },
  async get() {
    const rows = table.filter((row) => filters.every((filter) => (
      filter.op === '==' ? row[filter.field] === filter.value : false
    )));
    return {
      empty: rows.length === 0,
      size: rows.length,
      docs: rows.map((row) => {
        const snap = { ...row };
        return {
          id: row.id,
          ref: rowRef(table, row.id),
          data: () => ({ ...snap })
        };
      })
    };
  }
});

const tables = new Map([
  ['lectores', lectores],
  ['pending_local_opens', queue],
  ['entries', entries]
]);

require.cache[firestorePath] = {
  id: firestorePath,
  filename: firestorePath,
  loaded: true,
  exports: {
    db: {
      collection(name) {
        if (!tables.has(name)) tables.set(name, []);
        return query(tables.get(name), []);
      },
      batch() {
        const ops = [];
        return {
          delete(ref) { ops.push(() => ref.delete()); },
          set(ref, data, opts) { ops.push(() => ref.set(data, opts)); },
          async commit() {
            for (const op of ops) await op();
          }
        };
      }
    },
    FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    Timestamp: { fromDate: (date) => ({ __ts: date.toISOString() }) }
  }
};

require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    auth: (req, _res, next) => {
      req.user = { id: USERNAME, username: USERNAME, role: 'kiosk_puerta' };
      next();
    },
    requirePermission: () => (_req, _res, next) => next(),
    requireAnyPermission: () => (_req, _res, next) => next(),
    userHasAnyPermission: () => true,
    sendServerError: (_res, err) => { throw err; },
    sendRouteError: (_res, err) => { throw err; }
  }
};

[
  '../routes/lectores',
  '../lib/lectores',
  '../lib/pendingLocalOpens',
  '../lib/offlineEntries',
  '../lib/lectorPairing',
  '../lib/loginRateLimit',
  '../lib/auditLog'
].forEach((rel) => {
  delete require.cache[require.resolve(rel)];
});

const express = require('express');
const app = express();
app.use(express.json());
app.use(require('../routes/lectores'));

const { clearKioskDoorsCache } = require('../lib/lectores');
const { ingestOfflineEntries } = require('../lib/offlineEntries');

const listen = (target) => new Promise((resolve) => {
  const server = target.listen(0, '127.0.0.1', () => resolve(server));
});

let server;

const post = async (path, body) => {
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

const relay = (token) => ({
  driver: 'generic_http',
  host: '',
  port: 0,
  channel: 1,
  pulseMode: 'timed',
  pulseSeconds: 3,
  httpUrl: 'http://relay.invalid/pulse',
  httpMethod: 'POST',
  httpAuthToken: token
});

const enqueue = (id, doorId, token) => {
  queue.push({
    id,
    doorId,
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    reason: 'manual_open',
    localRelay: relay(token)
  });
};

const resetTo = (doorId) => {
  lectores.splice(0, lectores.length, {
    id: 'l1',
    nombre: 'Estacion 1',
    usuarioSistemaId: USERNAME,
    doorId,
    readerId: 'lector-1',
    direction: 'ambos',
    forceResync: false
  });
  queue.splice(0, queue.length);
  entries.splice(0, entries.length);
  clearKioskDoorsCache();
};

const warmOldDoor = async () => {
  const res = await post('/api/lectores/claim-pending-opens', { doorId: OLD_DOOR });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.opens, []);
};

const offlineEvent = (offlineLocalId, doorId) => ({
  offlineLocalId,
  doorId,
  readerId: 'lector-1',
  timestamp: new Date(NOW_MS - SIX_DAYS_MS).toISOString(),
  dniNormalized: '10000001',
  nombre: 'Persona de prueba',
  authorized: true,
  authorizationType: 'permanent',
  relayTriggered: true,
  movementType: 'ingreso'
});

describe('revocación de puerta contra la caché local de la estación', () => {
  before(async () => {
    server = await listen(app);
  });

  after(() => {
    server?.close();
  });

  beforeEach(() => {
    resetTo(OLD_DOOR);
  });

  it('tras mover el lector, claim-pending-opens no entrega ni consume la puerta anterior', async () => {
    await warmOldDoor();
    lectores[0].doorId = NEW_DOOR;
    enqueue('open-vieja', OLD_DOOR, OLD_RELAY);
    enqueue('open-nueva', NEW_DOOR, NEW_RELAY);

    const stale = await post('/api/lectores/claim-pending-opens', { doorId: OLD_DOOR });
    assert.equal(stale.status, 403);
    assert.equal(mentions(stale.data, OLD_RELAY), false);
    assert.equal(mentions(stale.data, NEW_RELAY), false);
    assert.deepEqual(queue.map((item) => item.id), ['open-vieja', 'open-nueva']);

    const current = await post('/api/lectores/claim-pending-opens', { doorId: NEW_DOOR });
    assert.equal(current.status, 200);
    assert.deepEqual((current.data.opens || []).map((item) => item.doorId), [NEW_DOOR]);
    assert.equal(mentions(current.data, NEW_RELAY), true);
    assert.equal(mentions(current.data, OLD_RELAY), false);
    assert.deepEqual(queue.map((item) => item.id), ['open-vieja']);
  });

  it('tras mover el lector, el heartbeat no reclama la puerta anterior', async () => {
    await warmOldDoor();
    lectores[0].doorId = NEW_DOOR;
    enqueue('open-vieja', OLD_DOOR, OLD_RELAY);
    enqueue('open-nueva', NEW_DOOR, NEW_RELAY);

    const stale = await post('/api/lectores/heartbeat', {
      doorId: OLD_DOOR,
      readerId: 'lector-1'
    });
    assert.equal(stale.status, 200);
    assert.deepEqual(stale.data.pendingOpens, []);
    assert.equal(stale.data.pendingOpensError, 'puerta_no_vinculada');
    assert.equal(mentions(stale.data, OLD_RELAY), false);
    assert.deepEqual(queue.map((item) => item.id), ['open-vieja', 'open-nueva']);

    const current = await post('/api/lectores/heartbeat', {
      doorId: NEW_DOOR,
      readerId: 'lector-1'
    });
    assert.equal(current.status, 200);
    assert.deepEqual((current.data.pendingOpens || []).map((item) => item.doorId), [NEW_DOOR]);
    assert.equal(mentions(current.data, OLD_RELAY), false);
    assert.equal(mentions(current.data, NEW_RELAY), true);
    assert.deepEqual(queue.map((item) => item.id), ['open-vieja']);
  });

  it('tras mover el lector, offline-entries no archiva un paso autorizado de la puerta anterior', async () => {
    await warmOldDoor();
    lectores[0].doorId = NEW_DOOR;

    const stale = await ingestOfflineEntries([
      offlineEvent('offline-vieja', OLD_DOOR)
    ], { actorId: USERNAME, username: USERNAME, nowMs: NOW_MS });

    assert.equal(stale.accepted, 0);
    assert.equal(stale.rejected, 1);
    assert.equal(stale.results[0].status, 'rejected');
    assert.equal(entries.length, 0);

    const current = await ingestOfflineEntries([
      offlineEvent('offline-nueva', NEW_DOOR)
    ], { actorId: USERNAME, username: USERNAME, nowMs: NOW_MS });

    assert.equal(current.accepted, 1);
    assert.equal(current.results[0].status, 'created');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].doorId, NEW_DOOR);
    assert.equal(entries[0].authorized, true);
    assert.equal(entries[0].accessAuthorized, true);
    assert.equal(entries[0].source, 'offline_kiosk');
    assert.equal(entries[0].declaredByKiosk, true);
    assert.equal(entries[0].timestamp.__ts, new Date(NOW_MS - SIX_DAYS_MS).toISOString());
  });

  it('sin lector vinculado, claim y offline no usan la puerta que quedó en caché', async () => {
    await warmOldDoor();
    lectores.splice(0, lectores.length);
    enqueue('open-vieja', OLD_DOOR, OLD_RELAY);

    const claimed = await post('/api/lectores/claim-pending-opens', { doorId: OLD_DOOR });
    assert.equal(claimed.status, 403);
    assert.equal(mentions(claimed.data, OLD_RELAY), false);
    assert.deepEqual(queue.map((item) => item.id), ['open-vieja']);

    const uploaded = await ingestOfflineEntries([
      offlineEvent('offline-desvinculada', OLD_DOOR)
    ], { actorId: USERNAME, username: USERNAME, nowMs: NOW_MS });
    assert.equal(uploaded.accepted, 0);
    assert.equal(uploaded.rejected, 1);
    assert.equal(entries.length, 0);
    assert.deepEqual(queue.map((item) => item.id), ['open-vieja']);
  });
});
