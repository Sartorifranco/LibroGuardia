/**
 * Citación dada de baja y caché de 45 s en el escaneo de puerta.
 *
 * La lista de citaciones de hoy queda en memoria (accessNominaMessages) y
 * processKioskScan la usa para autorizar un ingreso. Estas pruebas exigen que,
 * una vez desactivada la citación en el almacén, el escaneo no autorice ni
 * dispare el relé, aunque esa lista siga en memoria y se vuelva a leer.
 *
 * Cubren el mismo processKioskScan que usan POST /api/access/kiosk-scan y
 * POST /api/access/ingest (nube y relé local). No cubren el modo local-first
 * de la estación (otra caché, apagada por defecto) ni las alertas de asistencia,
 * que no abren la puerta.
 */
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const firestorePath = require.resolve('../firestore');
const functionsRoot = path.dirname(firestorePath);

const DNI_A = '28444555';
const DNI_B = '29555666';
const DOOR_ID = 'puerta-planta';
const READER_ID = 'INGRESO_P1';
const RELAY_URL = 'https://relay.example/open';

const clearFunctionsCache = () => {
  Object.keys(require.cache).forEach((key) => {
    if (key.startsWith(functionsRoot) && !key.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[key];
    }
  });
};

const makeFirestoreMock = ({ settings = {}, collections = {} } = {}) => {
  const settingsDocs = { ...settings };
  const stores = {
    people: [],
    authorizations: [],
    personalMaster: [],
    entries: [],
    accessEvents: [],
    doorAirlockStates: [],
    doorOpenCooldowns: [],
    visitas: [],
    ...collections
  };

  const makeQuery = (name, filters = []) => ({
    where(f, op, v) { return makeQuery(name, [...filters, { f, op, v }]); },
    limit(n) { return makeQuery(name, [...filters, { limit: n }]); },
    orderBy() { return makeQuery(name, filters); },
    async get() {
      const arr = stores[name] || [];
      const lim = filters.find((x) => x.limit != null);
      const active = filters.filter((x) => x.limit == null);
      let rows = arr.filter((doc) => active.every(({ f, op, v }) => {
        const val = doc[f];
        if (op === '==') return val === v;
        if (op === 'in') return Array.isArray(v) && v.includes(val);
        if (op === '<=') return val <= v;
        if (op === '>=') return val >= v;
        return true;
      }));
      if (lim) rows = rows.slice(0, lim.limit);
      return {
        empty: rows.length === 0,
        size: rows.length,
        docs: rows.map((r) => ({
          id: r.id,
          ref: {
            async set(payload, opts = {}) {
              const i = arr.findIndex((x) => x.id === r.id);
              if (i >= 0) arr[i] = opts.merge ? { ...arr[i], ...payload } : { id: r.id, ...payload };
            },
            async update(payload) {
              const i = arr.findIndex((x) => x.id === r.id);
              if (i >= 0) arr[i] = { ...arr[i], ...payload };
            }
          },
          data: () => ({ ...r })
        }))
      };
    }
  });

  const makeCollection = (name) => {
    if (name === 'settings') {
      return {
        doc(id) {
          return {
            async get() {
              const d = settingsDocs[id];
              return { exists: d != null, id, data: () => (d ? { ...d } : {}) };
            },
            async set(payload, opts = {}) {
              settingsDocs[id] = opts.merge
                ? { ...(settingsDocs[id] || {}), ...payload }
                : { ...payload };
            }
          };
        }
      };
    }
    const arr = stores[name] || (stores[name] = []);
    return {
      where(f, op, v) { return makeQuery(name, [{ f, op, v }]); },
      orderBy() { return makeQuery(name, []); },
      limit(n) { return makeQuery(name, [{ limit: n }]); },
      doc(id) {
        const realId = id || `auto-${Math.random().toString(36).slice(2)}`;
        return {
          id: realId,
          async get() {
            const d = arr.find((x) => x.id === realId);
            return {
              exists: Boolean(d),
              id: realId,
              data: () => (d ? { ...d } : undefined),
              ref: {}
            };
          },
          async set(payload, opts = {}) {
            const i = arr.findIndex((x) => x.id === realId);
            if (i >= 0) arr[i] = opts.merge ? { ...arr[i], ...payload } : { id: realId, ...payload };
            else arr.push({ id: realId, ...payload });
          },
          async update(payload) {
            const i = arr.findIndex((x) => x.id === realId);
            if (i >= 0) arr[i] = { ...arr[i], ...payload };
            else arr.push({ id: realId, ...payload });
          }
        };
      },
      async add(payload) {
        const id = `${name}-${arr.length + 1}`;
        arr.push({ id, ...payload });
        return { id };
      }
    };
  };

  return {
    db: {
      collection: makeCollection,
      async runTransaction(fn) {
        const writes = [];
        const tx = {
          get: (ref) => ref.get(),
          set(ref, data, opts) { writes.push(() => ref.set(data, opts)); return tx; }
        };
        const result = await fn(tx);
        for (const write of writes) await write();
        return result;
      }
    },
    FieldValue: {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      increment: (n) => ({ __inc: n }),
      arrayUnion: (...a) => ({ __arrayUnion: a })
    },
    Timestamp: {},
    stores,
    settingsDocs
  };
};

const door = (relayMode) => ({
  id: DOOR_ID,
  name: 'Puerta planta',
  relayMode,
  autoOpenOnAuth: true,
  authMethods: ['dni', 'credential'],
  readers: [{ id: READER_ID, direction: 'ingreso' }],
  readerIds: [READER_ID],
  pulseSeconds: 3,
  device: relayMode === 'local'
    ? { driver: 'sr201', host: '192.168.0.38', channel: 1, port: 6722 }
    : { driver: 'generic_http', httpUrl: RELAY_URL, httpMethod: 'POST' }
});

const buildSettings = (relayMode) => ({
  doorsConfig: {
    defaultDoorId: DOOR_ID,
    doors: [door(relayMode)]
  },
  accessControl: {
    enabled: true,
    triggerOn: 'ingreso',
    pulseMode: 'timed',
    pulseSeconds: 3,
    host: '',
    bridgeUrl: '',
    denyMessage: 'Acceso denegado: no tiene autorización vigente'
  }
});

const employee = ({ id, dni, name }) => ({
  id: `master-${id}`,
  personId: id,
  source: 'nomina',
  active: true,
  name,
  idNumberNormalized: dni,
  legajoNormalized: id === 'p-ana' ? '4101' : '4102',
  centroCosto: 'BACAR SA - Transporte',
  requiresCitacion: true,
  authorizationPolicy: 'citacion_shift',
  conCitacionRaw: 'SI'
});

const person = ({ id, dni, name }) => ({
  id,
  dniNormalized: dni,
  nombre: name,
  name,
  active: true,
  allowedDoorIds: [DOOR_ID]
});

const citacion = ({ id, personId, dni, name, dateString }) => ({
  id,
  active: true,
  type: 'citacion',
  personId,
  idNumberNormalized: dni,
  legajoNormalized: personId === 'p-ana' ? '4101' : '4102',
  name,
  appointmentDate: dateString,
  startDate: dateString,
  endDate: dateString,
  allowedDoorIds: [DOOR_ID]
});

// PDF417 de DNI (no un número suelto: 7–8 dígitos hex los toma como credencial).
const scanRaw = (dni, lastName, firstName) =>
  `${READER_ID}#00512345678@${lastName}@${firstName}@F@${dni}@B@01/01/1990@01/01/2020`;

const install = (relayMode) => {
  const { getArgentinaDateParts } = require('../lib/normalize');
  const { dateString } = getArgentinaDateParts(new Date());
  const people = [
    person({ id: 'p-ana', dni: DNI_A, name: 'Ana Perez' }),
    person({ id: 'p-beto', dni: DNI_B, name: 'Beto Gomez' })
  ];
  const authorizations = [
    citacion({ id: 'cit-ana', personId: 'p-ana', dni: DNI_A, name: 'Ana Perez', dateString }),
    citacion({ id: 'cit-beto', personId: 'p-beto', dni: DNI_B, name: 'Beto Gomez', dateString })
  ];
  const personalMaster = [
    employee({ id: 'p-ana', dni: DNI_A, name: 'Ana Perez' }),
    employee({ id: 'p-beto', dni: DNI_B, name: 'Beto Gomez' })
  ];
  const mock = makeFirestoreMock({
    settings: buildSettings(relayMode),
    collections: { people, authorizations, personalMaster }
  });

  clearFunctionsCache();
  require.cache[firestorePath] = {
    id: firestorePath,
    filename: firestorePath,
    loaded: true,
    exports: mock
  };

  return {
    mock,
    dateString,
    accessControl: require('../accessControl'),
    nomina: require('../lib/accessNominaMessages')
  };
};

describe('escaneo de puerta con citación cancelada y caché de hoy', () => {
  let originalFirestore;
  let originalFetch;
  const fetchCalls = [];

  beforeEach(() => {
    originalFirestore = require.cache[firestorePath];
    originalFetch = global.fetch;
    fetchCalls.length = 0;
    global.fetch = async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    clearFunctionsCache();
    if (originalFirestore) require.cache[firestorePath] = originalFirestore;
    else delete require.cache[firestorePath];
  });

  after(() => {
    clearFunctionsCache();
  });

  it('con la citación activa el ingreso abre el relé en la nube', async () => {
    const { accessControl } = install('cloud');
    const res = await accessControl.processKioskScan({
      rawData: scanRaw(DNI_A, 'PEREZ', 'ANA'),
      username: 'kiosk',
      doorId: DOOR_ID,
      readerId: READER_ID
    });

    assert.equal(res.ok, true);
    assert.equal(res.movementType, 'ingreso');
    assert.equal(res.personId, 'p-ana');
    assert.equal(res.authorized, true);
    assert.equal(res.relayTriggered, true);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, RELAY_URL);
  });

  it('desactivar la citación y volver a leer la lista cacheada no autoriza ni abre', async () => {
    const { accessControl, nomina, mock } = install('cloud');

    // Llena la lista en memoria mientras la citación sigue activa.
    const warmed = await nomina.prefetchNominaAccessData({
      personId: 'p-ana',
      dniNormalized: DNI_A
    });
    assert.ok(
      warmed.citacionesToday.some((item) => item.id === 'cit-ana'),
      'la caché tiene que haber cargado la citación vigente'
    );

    // Misma escritura que DELETE /api/admin/authorizations/:id (active: false).
    await mock.db.collection('authorizations').doc('cit-ana').update({ active: false });

    // Segunda lectura del mismo módulo: si sigue siendo la copia vieja, el
    // escaneo de abajo no puede usarla para abrir.
    const reread = await nomina.prefetchNominaAccessData({
      personId: 'p-ana',
      dniNormalized: DNI_A
    });
    const staleStillListed = reread.citacionesToday.some((item) => item.id === 'cit-ana');

    const res = await accessControl.processKioskScan({
      rawData: scanRaw(DNI_A, 'PEREZ', 'ANA'),
      username: 'kiosk',
      doorId: DOOR_ID,
      readerId: READER_ID
    });

    assert.equal(res.ok, true);
    assert.equal(res.movementType, 'ingreso');
    assert.equal(res.personId, 'p-ana');
    assert.equal(
      res.authorized,
      false,
      staleStillListed
        ? 'la citación ya está inactiva en el almacén; la lista cacheada no puede autorizar el ingreso'
        : 'la citación inactiva no puede autorizar el ingreso'
    );
    assert.equal(res.relayTriggered, false);
    assert.equal(res.localRelay, null);
    assert.equal(fetchCalls.length, 0, 'el relé de la nube no se dispara');

    // La otra citación del día, que sigue activa, sí abre. Así una corrección
    // no puede limitarse a ignorar toda la lista.
    const other = await accessControl.processKioskScan({
      rawData: scanRaw(DNI_B, 'GOMEZ', 'BETO'),
      username: 'kiosk',
      doorId: DOOR_ID,
      readerId: READER_ID
    });
    assert.equal(other.ok, true);
    assert.equal(other.personId, 'p-beto');
    assert.equal(other.movementType, 'ingreso');
    assert.equal(other.authorized, true);
    assert.equal(other.relayTriggered, true);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, RELAY_URL);
  });

  it('en modo local no entrega datos para que el puente abra el relé', async () => {
    const { accessControl, nomina, mock } = install('local');
    await nomina.prefetchNominaAccessData({
      personId: 'p-ana',
      dniNormalized: DNI_A
    });
    await mock.db.collection('authorizations').doc('cit-ana').update({ active: false });
    await nomina.prefetchNominaAccessData({
      personId: 'p-ana',
      dniNormalized: DNI_A
    });

    const res = await accessControl.processKioskScan({
      rawData: scanRaw(DNI_A, 'PEREZ', 'ANA'),
      username: 'kiosk',
      doorId: DOOR_ID,
      readerId: READER_ID
    });

    assert.equal(res.ok, true);
    assert.equal(res.movementType, 'ingreso');
    assert.equal(res.personId, 'p-ana');
    assert.equal(res.relayMode, 'local');
    assert.equal(res.authorized, false);
    assert.equal(res.relayTriggered, false);
    assert.equal(res.localRelay, null);
    assert.equal(fetchCalls.length, 0);
  });
});
