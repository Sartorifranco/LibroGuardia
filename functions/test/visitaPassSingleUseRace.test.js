/**
 * Uso único de un pase de visita en el ingreso por nube (processKioskScan).
 *
 * Dos lecturas solapadas del mismo pase de un solo ingreso no pueden abrir
 * dos puertas. La escritura del estado se demora a propósito hasta que las
 * dos lecturas ya vieron el pase sin usar: un segundo get fuera de una
 * transacción, entre el chequeo y el uso, sigue viendo el pase libre.
 * runTransaction del mock sigue el cliente @google-cloud/firestore 7.11.6:
 * las escrituras se aplican al commitear y, si el documento cambió, el
 * callback se vuelve a ejecutar (ABORTED, como máximo 5 intentos).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');

process.env.SITE_COMPILER_AUTOCOMPILE = '0';

const PASS = 'MSSV1.0123456789ABCDEF0123456789ABCDEF';
const DNI = '30111222';
// PDF417 del DNI argentino. Un número suelto de 7–8 dígitos lo toma el lector como credencial.
const DNI_SCAN = `001@PEREZ@JUAN@M@${DNI}@A@01/01/1990@01/01/2020`;
const DOOR_A = 'puerta-a';
const DOOR_B = 'puerta-b';

const firestorePath = require.resolve('../firestore');
const functionsRoot = path.dirname(firestorePath);
const als = new AsyncLocalStorage();

const clearFunctionsCache = () => {
  Object.keys(require.cache).forEach((key) => {
    if (key.startsWith(functionsRoot) && !key.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[key];
    }
  });
};

const isSentinel = (value) => value && typeof value === 'object' && value._fv;

const applySentinels = (payload, prev) => {
  const out = {};
  Object.entries(payload || {}).forEach(([key, value]) => {
    if (!isSentinel(value)) {
      out[key] = value;
      return;
    }
    if (value._fv === 'ts') out[key] = new Date().toISOString();
    else if (value._fv === 'inc') out[key] = (Number(prev && prev[key]) || 0) + Number(value.n || 0);
    else if (value._fv === 'union') {
      const cur = Array.isArray(prev && prev[key]) ? prev[key] : [];
      out[key] = [...cur, ...value.a.filter((item) => !cur.includes(item))];
    }
  });
  return out;
};

const createFirestore = () => {
  const docs = new Map();
  let seq = 0;
  const race = {
    armed: false,
    ids: new Set(),
    observed: new Set(),
    atVisitWrite: new Set(),
    finished: new Set(),
    entryQueue: [],
    visitQueue: []
  };
  let applyingTx = false;

  const versionOf = (docPath) => (docs.get(docPath) ? docs.get(docPath).version : 0);

  const snapshot = (docPath) => {
    const cur = docs.get(docPath);
    return {
      exists: Boolean(cur),
      id: docPath.split('/').pop(),
      ref: docApi(docPath),
      data: () => (cur ? structuredClone(cur.data) : undefined),
      get: (field) => (cur ? cur.data[field] : undefined)
    };
  };

  const allObservedOrFinished = () => {
    for (const id of race.ids) {
      if (!race.observed.has(id) && !race.finished.has(id)) return false;
    }
    return race.ids.size > 0;
  };

  const allVisitWritesOrFinished = () => {
    for (const id of race.ids) {
      if (!race.atVisitWrite.has(id) && !race.finished.has(id)) return false;
    }
    return race.ids.size > 0;
  };

  const flushRace = () => {
    if (!race.armed) return;
    if (allObservedOrFinished()) {
      const pending = race.entryQueue.splice(0);
      pending.forEach((release) => release());
    }
    if (allVisitWritesOrFinished()) {
      const pending = race.visitQueue.splice(0);
      pending.forEach((release) => release());
    }
  };

  const noteRead = () => {
    const ctx = als.getStore();
    if (!race.armed || !ctx) return;
    race.observed.add(ctx.id);
    flushRace();
  };

  const beforeEntryWrite = async () => {
    const ctx = als.getStore();
    if (!race.armed || applyingTx || !ctx) return;
    if (allObservedOrFinished()) return;
    await new Promise((resolve) => race.entryQueue.push(resolve));
  };

  const beforeVisitWrite = async () => {
    const ctx = als.getStore();
    if (!race.armed || applyingTx || !ctx) return;
    race.atVisitWrite.add(ctx.id);
    flushRace();
    if (allVisitWritesOrFinished()) return;
    await new Promise((resolve) => race.visitQueue.push(resolve));
  };

  const writeDoc = (docPath, payload, { merge = false, update = false } = {}) => {
    const cur = docs.get(docPath);
    if (update && !cur) {
      const err = new Error(`No existe ${docPath}`);
      err.code = 5;
      throw err;
    }
    const prev = cur ? cur.data : {};
    const patch = applySentinels(payload, prev);
    const data = (merge || update) ? { ...prev, ...patch } : patch;
    docs.set(docPath, { version: (cur ? cur.version : 0) + 1, data });
  };

  const docApi = (docPath) => ({
    kind: 'doc',
    path: docPath,
    id: docPath.split('/').pop(),
    collection: (name) => collectionApi(`${docPath}/${name}`),
    async get() {
      if (docPath.startsWith('visitas/')) noteRead();
      return snapshot(docPath);
    },
    async set(payload, opts = {}) {
      if (docPath.startsWith('visitas/')) await beforeVisitWrite();
      writeDoc(docPath, payload, { merge: Boolean(opts.merge) });
    },
    async update(payload) {
      if (docPath.startsWith('visitas/')) await beforeVisitWrite();
      writeDoc(docPath, payload, { update: true });
    }
  });

  const queryApi = (collPath, filters, order) => ({
    kind: 'query',
    where(field, op, value) {
      return queryApi(collPath, [...filters, { field, op, value }], order);
    },
    orderBy(field, direction = 'asc') {
      return queryApi(collPath, filters, { field, direction });
    },
    limit(count) {
      return queryApi(collPath, [...filters, { limit: count }], order);
    },
    async get() {
      return runQuery(collPath, filters, order);
    }
  });

  const runQuery = async (collPath, filters, order) => {
    if (collPath === 'visitas') noteRead();
    const limit = filters.find((filter) => Object.prototype.hasOwnProperty.call(filter, 'limit'));
    const active = filters.filter((filter) => !Object.prototype.hasOwnProperty.call(filter, 'limit'));
    const prefix = `${collPath}/`;
    let rows = [];
    for (const [docPath, stored] of docs) {
      if (!docPath.startsWith(prefix)) continue;
      if (docPath.slice(prefix.length).includes('/')) continue;
      const data = stored.data;
      const ok = active.every((filter) => {
        const value = data[filter.field];
        if (filter.op === '==') return value === filter.value;
        if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(value);
        if (filter.op === '<=') return value <= filter.value;
        if (filter.op === '>=') return value >= filter.value;
        return false;
      });
      if (ok) rows.push(docApi(docPath));
    }
    if (order) {
      const dir = order.direction === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const av = docs.get(a.path).data[order.field];
        const bv = docs.get(b.path).data[order.field];
        if (av === bv) return 0;
        return av > bv ? dir : -dir;
      });
    }
    if (limit) rows = rows.slice(0, limit.limit);
    return {
      empty: rows.length === 0,
      size: rows.length,
      docs: rows.map((ref) => {
        const stored = docs.get(ref.path);
        const data = structuredClone(stored.data);
        return {
          id: ref.id,
          ref,
          readVersion: stored.version,
          data: () => structuredClone(data)
        };
      })
    };
  };

  const collectionApi = (collPath) => ({
    doc: (id) => docApi(`${collPath}/${id || `auto-${++seq}`}`),
    where: (field, op, value) => queryApi(collPath, [{ field, op, value }], null),
    orderBy: (field, direction) => queryApi(collPath, [], { field, direction }),
    limit: (count) => queryApi(collPath, [{ limit: count }], null),
    async add(payload) {
      if (collPath === 'entries') await beforeEntryWrite();
      const id = `${collPath}-${++seq}`;
      const docPath = `${collPath}/${id}`;
      writeDoc(docPath, payload, { merge: false });
      return docApi(docPath);
    },
    async get() {
      return runQuery(collPath, [], null);
    }
  });

  const db = {
    collection: (name) => collectionApi(name),
    async runTransaction(fn) {
      const maxAttempts = 5;
      let lastError;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const reads = new Map();
        const writes = [];
        let wrote = false;
        const tx = {
          async get(target) {
            if (wrote) {
              throw new Error('Firestore transactions require all reads to be executed before all writes.');
            }
            let snap;
            if (target && target.kind === 'query') {
              snap = await target.get();
              snap.docs.forEach((doc) => reads.set(doc.ref.path, doc.readVersion));
            } else {
              const docPath = target.path;
              reads.set(docPath, versionOf(docPath));
              if (docPath.startsWith('visitas/')) noteRead();
              snap = snapshot(docPath);
            }
            await Promise.resolve();
            return snap;
          },
          set(ref, data, opts = {}) {
            wrote = true;
            writes.push({ path: ref.path, data, merge: Boolean(opts.merge), update: false });
            return tx;
          },
          update(ref, data) {
            wrote = true;
            writes.push({ path: ref.path, data, update: true });
            return tx;
          }
        };
        try {
          const result = await fn(tx);
          for (const [docPath, ver] of reads) {
            if (versionOf(docPath) !== ver) {
              const err = new Error('transaction aborted');
              err.code = 10;
              throw err;
            }
          }
          applyingTx = true;
          try {
            writes.forEach((write) => writeDoc(write.path, write.data, write));
          } finally {
            applyingTx = false;
          }
          return result;
        } catch (err) {
          lastError = err;
          if (!err || err.code !== 10 || attempt === maxAttempts - 1) throw err;
        }
      }
      throw lastError;
    }
  };

  return {
    db,
    FieldValue: {
      serverTimestamp: () => ({ _fv: 'ts' }),
      increment: (n) => ({ _fv: 'inc', n }),
      arrayUnion: (...a) => ({ _fv: 'union', a })
    },
    Timestamp: { now: () => new Date().toISOString() },
    docs,
    armRace(ids) {
      race.armed = true;
      race.ids = new Set(ids);
      race.observed.clear();
      race.atVisitWrite.clear();
      race.finished.clear();
      race.entryQueue.length = 0;
      race.visitQueue.length = 0;
    },
    finish(id) {
      if (!race.armed) return;
      race.finished.add(id);
      flushRace();
    },
    visitEstado(id) {
      const cur = docs.get(`visitas/${id}`);
      return cur ? cur.data.estado : null;
    }
  };
};

const door = (id, relayMode) => ({
  id,
  name: id,
  relayMode,
  autoOpenOnAuth: true,
  authMethods: ['dni'],
  readers: [{ id: `reader-${id}`, direction: 'ingreso' }],
  readerIds: [`reader-${id}`],
  pulseSeconds: 1,
  pulseMode: 'timed',
  device: {
    driver: 'generic_http',
    httpUrl: `https://relay.test/${id}`,
    httpMethod: 'POST'
  }
});

const seed = (mock, { estado = 'autorizada', relayMode = 'cloud', duracion = 'un_ingreso' } = {}) => {
  mock.docs.set('settings/doorsConfig', {
    version: 1,
    data: {
      defaultDoorId: DOOR_A,
      doors: [door(DOOR_A, relayMode), door(DOOR_B, relayMode)],
      airlockGroups: []
    }
  });
  mock.docs.set('settings/accessControl', {
    version: 1,
    data: {
      enabled: true,
      triggerOn: 'ingreso',
      denyMessage: 'Acceso denegado: no tiene autorización vigente',
      pulseMode: 'timed',
      pulseSeconds: 1
    }
  });
  mock.docs.set('visitas/v1', {
    version: 1,
    data: {
      estado,
      passCode: PASS,
      dniVisitante: DNI,
      dniVisitanteNormalized: DNI,
      nombreVisitante: 'Visita Prueba',
      fechaHoraEsperada: new Date().toISOString(),
      allowedDoorIds: [DOOR_A, DOOR_B],
      duracion
    }
  });
};

const install = (mock) => {
  clearFunctionsCache();
  require.cache[firestorePath] = {
    id: firestorePath,
    filename: firestorePath,
    loaded: true,
    exports: mock
  };
  return require('../accessControl');
};

const summarize = (results, fetches) => JSON.stringify({
  fetches,
  results: (results || []).map((result) => ({
    authorized: result && result.authorized,
    relayTriggered: result && result.relayTriggered,
    relayError: result && result.relayError,
    denialReason: result && result.denialReason,
    movementType: result && result.movementType,
    relayMode: result && result.relayMode,
    localRelay: Boolean(result && result.localRelay),
    message: result && result.message
  }))
});

describe('pase de un solo ingreso en la nube', () => {
  let fetches;
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetches = [];
    global.fetch = async (url) => {
      fetches.push(String(url));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    clearFunctionsCache();
  });

  const scan = (accessControl, mock, id, rawData, doorId) => als.run({ id }, async () => {
    try {
      return await accessControl.processKioskScan({
        rawData,
        username: 'kiosk.puerta',
        doorId,
        readerId: `reader-${doorId}`
      });
    } finally {
      mock.finish(id);
    }
  });

  it('el primer ingreso abre la puerta y el siguiente, ya con el pase usado, no', async () => {
    const mock = createFirestore();
    seed(mock);
    const accessControl = install(mock);

    const first = await scan(accessControl, mock, 'solo', PASS, DOOR_A);
    const second = await scan(accessControl, mock, 'despues', PASS, DOOR_B);

    assert.equal(first.authorized, true, summarize([first], fetches));
    assert.equal(first.relayTriggered, true, summarize([first], fetches));
    assert.equal(second.relayTriggered, false, summarize([first, second], fetches));
    assert.deepEqual(fetches, [`https://relay.test/${DOOR_A}`]);
    assert.equal(mock.visitEstado('v1'), 'ingreso_registrado');
  });

  it('dos lecturas QR solapadas en dos puertas abren una sola vez', async () => {
    const mock = createFirestore();
    seed(mock);
    const accessControl = install(mock);
    mock.armRace(['qr-a', 'qr-b']);

    const results = await Promise.all([
      scan(accessControl, mock, 'qr-a', PASS, DOOR_A),
      scan(accessControl, mock, 'qr-b', PASS, DOOR_B)
    ]);

    assert.equal(fetches.length, 1, summarize(results, fetches));
    assert.equal(results.filter((result) => result.relayTriggered).length, 1, summarize(results, fetches));
    assert.equal(mock.visitEstado('v1'), 'ingreso_registrado');
  });

  it('dos lecturas del DNI solapadas en dos puertas abren una sola vez', async () => {
    const mock = createFirestore();
    seed(mock);
    const accessControl = install(mock);
    mock.armRace(['dni-a', 'dni-b']);

    const results = await Promise.all([
      scan(accessControl, mock, 'dni-a', DNI_SCAN, DOOR_A),
      scan(accessControl, mock, 'dni-b', DNI_SCAN, DOOR_B)
    ]);

    assert.equal(fetches.length, 1, summarize(results, fetches));
    assert.equal(results.filter((result) => result.relayTriggered).length, 1, summarize(results, fetches));
    assert.equal(mock.visitEstado('v1'), 'ingreso_registrado');
  });

  it('QR y DNI del mismo pase, a la vez y en puertas distintas, abren una sola vez', async () => {
    const mock = createFirestore();
    seed(mock);
    const accessControl = install(mock);
    mock.armRace(['qr', 'dni']);

    const results = await Promise.all([
      scan(accessControl, mock, 'qr', PASS, DOOR_A),
      scan(accessControl, mock, 'dni', DNI_SCAN, DOOR_B)
    ]);

    assert.equal(fetches.length, 1, summarize(results, fetches));
    assert.equal(results.filter((result) => result.relayTriggered).length, 1, summarize(results, fetches));
  });

  it('un pase pendiente de un solo ingreso tampoco se abre dos veces a la vez', async () => {
    const mock = createFirestore();
    seed(mock, { estado: 'pendiente' });
    const accessControl = install(mock);
    mock.armRace(['p-a', 'p-b']);

    const results = await Promise.all([
      scan(accessControl, mock, 'p-a', PASS, DOOR_A),
      scan(accessControl, mock, 'p-b', PASS, DOOR_B)
    ]);

    assert.equal(fetches.length, 1, summarize(results, fetches));
    assert.equal(results.filter((result) => result.relayTriggered).length, 1, summarize(results, fetches));
  });

  it('dos lecturas QR solapadas de la misma puerta abren una sola vez', async () => {
    const mock = createFirestore();
    seed(mock);
    const accessControl = install(mock);
    mock.armRace(['misma-1', 'misma-2']);

    const results = await Promise.all([
      scan(accessControl, mock, 'misma-1', PASS, DOOR_A),
      scan(accessControl, mock, 'misma-2', PASS, DOOR_A)
    ]);

    assert.equal(fetches.length, 1, summarize(results, fetches));
    assert.equal(results.filter((result) => result.relayTriggered).length, 1, summarize(results, fetches));
  });

  it('un pase por día, todavía sin usar, tampoco abre dos puertas a la vez', async () => {
    const mock = createFirestore();
    seed(mock, { duracion: 'dia' });
    const accessControl = install(mock);
    mock.armRace(['dia-a', 'dia-b']);

    const results = await Promise.all([
      scan(accessControl, mock, 'dia-a', PASS, DOOR_A),
      scan(accessControl, mock, 'dia-b', PASS, DOOR_B)
    ]);

    assert.equal(fetches.length, 1, summarize(results, fetches));
    assert.equal(results.filter((result) => result.relayTriggered).length, 1, summarize(results, fetches));
  });

  it('en modo local, dos lecturas solapadas mandan un solo pulso a la estación', async () => {
    const mock = createFirestore();
    seed(mock, { relayMode: 'local' });
    const accessControl = install(mock);
    mock.armRace(['loc-a', 'loc-b']);

    const results = await Promise.all([
      scan(accessControl, mock, 'loc-a', PASS, DOOR_A),
      scan(accessControl, mock, 'loc-b', PASS, DOOR_B)
    ]);

    const fires = results.filter((result) => result.authorized && result.relayMode === 'local' && result.localRelay);
    assert.equal(fires.length, 1, summarize(results, fetches));
    assert.equal(fetches.length, 0, summarize(results, fetches));
  });
});
