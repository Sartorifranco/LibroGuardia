/**
 * Un ingreso personal (POST /api/entries) o un presente desde asistencia
 * (POST /api/guard/attendance/register-entry) no manda puerta. La decisión
 * trata “sin puerta” como permitido y openDoor pulsa la puerta por defecto.
 *
 * Estas pruebas recorren las rutas reales, la decisión de acceso y el driver
 * SR201 hasta el POST /pulse del puente. Fallan mientras esa apertura ocurra
 * para una persona que hoy está autorizada pero no tiene esa puerta en la
 * lista. Pasan cuando la puerta que se pulsa es exactamente la que se
 * autorizó, y cuando no se pulsa una puerta que la lista no incluye.
 *
 * Puertas que comparten el mismo fallo y no se cubren acá:
 * - POST /api/guard/exceptional-entry y el ingreso de emergencia de
 *   POST /api/entries: exigen access.exceptional_entry. Esos roles también
 *   tienen access.manual_open, así que ya pueden pulsar la puerta.
 * - POST /api/guard/attendance/bulk-present: registra el libro y no llama
 *   a triggerAccessIfAuthorized.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const BRIDGE_SECRET_PLACEHOLDER = 'test-bridge-secret-placeholder';

const person = (id, dni, allowedDoorIds) => ({
  id,
  dniNormalized: dni,
  nombre: `Persona ${dni}`,
  active: true,
  allowedDoorIds
});

const permanentAuth = (personId) => ({
  personId,
  type: 'permanent',
  active: true,
  daysOfWeek: null,
  timeWindow: null
});

const door = (id, name, bridgePath, channel) => ({
  id,
  name,
  active: true,
  relayMode: 'cloud',
  pulseMode: 'jog',
  pulseSeconds: 1,
  autoOpenOnAuth: true,
  device: {
    driver: 'sr201',
    bridgeUrl: bridgePath,
    bridgeSecret: BRIDGE_SECRET_PLACEHOLDER,
    host: '203.0.113.10',
    port: 6722,
    channel
  }
});

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});

describe('ingreso sin puerta no pulsa una puerta fuera de la lista', () => {
  let bridge;
  let bridgeOrigin;
  let pulses;
  let mem;
  let srv;
  const flip = { enabled: false, reads: 0 };

  const token = () => signTestToken({ id: 'monitoreo', role: 'monitoreo' });

  const pulsesTo = (doorPath) => pulses.filter((pulse) => pulse.url.startsWith(`/${doorPath}/`));

  const pendingLocalOpens = async () => {
    const snap = await mem.db.collection('pending_local_opens').get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  };

  const assertDoorNotPulsed = async (doorPath) => {
    assert.equal(
      pulsesTo(doorPath).length,
      0,
      `se pulsó ${doorPath}: ${JSON.stringify(pulses)}`
    );
    const queued = await pendingLocalOpens();
    assert.equal(
      queued.filter((row) => String(row.doorId || '').includes(doorPath) || row.doorId === `puerta-${doorPath}`).length,
      0,
      `quedó en cola local: ${JSON.stringify(queued)}`
    );
  };

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    pulses = [];
    bridge = await listen((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
        if (req.method === 'POST' && String(req.url || '').endsWith('/pulse')) {
          pulses.push({ url: req.url, body });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, command: 'pulse' }));
      });
    });
    const { port } = bridge.address();
    bridgeOrigin = `http://127.0.0.1:${port}`;

    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          monitoreo: {
            username: 'monitoreo',
            role: 'monitoreo',
            active: true,
            passwordVersion: 1,
            permissions: []
          }
        },
        people: {
          'p-vacio': person('p-vacio', '30111222', []),
          'p-deposito': person('p-deposito', '30111333', ['puerta-deposito'])
        },
        authorizations: {
          'auth-vacio': permanentAuth('p-vacio'),
          'auth-deposito': permanentAuth('p-deposito')
        },
        settings: {
          accessControl: {
            enabled: true,
            triggerOn: 'ingreso',
            allowManualOverride: false,
            pulseMode: 'jog',
            pulseSeconds: 1,
            host: '203.0.113.10',
            port: 6722,
            relayChannel: 1,
            bridgeUrl: '',
            bridgeSecret: ''
          },
          doorsConfig: {
            version: 1,
            defaultDoorId: 'puerta-principal',
            doors: [
              door('puerta-principal', 'Portón principal', `${bridgeOrigin}/principal`, 1),
              door('puerta-deposito', 'Depósito', `${bridgeOrigin}/deposito`, 2)
            ],
            airlockGroups: []
          }
        }
      }
    });

    const realCollection = mem.db.collection.bind(mem.db);
    mem.db.collection = (name) => {
      const col = realCollection(name);
      if (name !== 'settings') return col;
      return {
        ...col,
        doc(id) {
          const ref = col.doc(id);
          if (id !== 'doorsConfig') return ref;
          return {
            ...ref,
            async get() {
              const snap = await ref.get();
              if (!flip.enabled) return snap;
              flip.reads += 1;
              const data = { ...(snap.data() || {}) };
              // Primera lectura: la puerta que la persona sí tiene.
              // Lecturas siguientes: la puerta por defecto, que no tiene.
              data.defaultDoorId = flip.reads === 1 ? 'puerta-deposito' : 'puerta-principal';
              return {
                id: snap.id,
                exists: true,
                ref: snap.ref,
                data: () => data
              };
            }
          };
        }
      };
    };

    srv = await startRouters(['routes/entries.js', 'routes/attendance.js']);
  });

  after(async () => {
    if (srv) await srv.close();
    if (bridge) {
      await new Promise((resolve) => bridge.close(resolve));
    }
  });

  beforeEach(() => {
    pulses.length = 0;
    flip.enabled = false;
    flip.reads = 0;
    mem.setDoc('doorOpenCooldowns', 'puerta-principal', { doorId: 'puerta-principal', lastOpenAtMs: 0 });
    mem.setDoc('doorOpenCooldowns', 'puerta-deposito', { doorId: 'puerta-deposito', lastOpenAtMs: 0 });
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  const postEntry = (body) => srv.request('POST', '/api/entries', {
    token: token(),
    body: {
      type: 'personal',
      movementType: 'ingreso',
      entrySource: 'manual',
      ...body
    }
  });

  const postAttendance = (body) => srv.request('POST', '/api/guard/attendance/register-entry', {
    token: token(),
    body: { movementType: 'ingreso', ...body }
  });

  it('POST /api/entries con lista vacía no pulsa la puerta por defecto', async () => {
    const res = await postEntry({ name: 'Persona 30111222', idNumber: '30111222' });
    assert.equal(res.status, 201, res.text);
    assert.equal(pulses.length, 0, JSON.stringify(pulses));
    assert.notEqual(res.body?.access?.relay?.triggered, true);
    assert.notEqual(res.body?.entry?.relayTriggered, true);
    assert.equal((await pendingLocalOpens()).length, 0);
  });

  it('POST /api/entries no pulsa la puerta por defecto si la lista es otra puerta', async () => {
    const res = await postEntry({ name: 'Persona 30111333', idNumber: '30111333' });
    assert.equal(res.status, 201, res.text);
    assert.notEqual(res.body?.access?.relay?.triggered, true);
    await assertDoorNotPulsed('principal');
    assert.equal(pulses.length, 0, JSON.stringify(pulses));
  });

  it('POST /api/entries con doorId permitido pulsa esa puerta y no la de defecto', async () => {
    const res = await postEntry({
      name: 'Persona 30111333',
      idNumber: '30111333',
      doorId: 'puerta-deposito'
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(pulsesTo('deposito').length, 1, JSON.stringify(pulses));
    assert.equal(pulsesTo('principal').length, 0, JSON.stringify(pulses));
    assert.equal(pulses.length, 1, JSON.stringify(pulses));
    assert.equal(res.body?.access?.door?.id, 'puerta-deposito');
    assert.equal(res.body?.access?.relay?.triggered, true);
    const queued = await pendingLocalOpens();
    assert.equal(queued.length, 0);
  });

  it('POST /api/entries con doorId ajeno no pulsa esa puerta ni la de defecto', async () => {
    const res = await postEntry({
      name: 'Persona 30111333',
      idNumber: '30111333',
      doorId: 'puerta-principal'
    });
    assert.equal(res.status, 201, res.text);
    assert.notEqual(res.body?.access?.relay?.triggered, true);
    assert.equal(pulses.length, 0, JSON.stringify(pulses));
    assert.equal((await pendingLocalOpens()).length, 0);
  });

  it('sin doorId no abre la puerta por defecto aunque la primera lectura sea una puerta permitida', async () => {
    // La primera lectura de doorsConfig devuelve puerta-deposito (está en la
    // lista). Las siguientes devuelven puerta-principal (no está). Omitir
    // doorId no autoriza a pulsar ninguna de las dos: ni la de la primera
    // lectura ni la que aparecería si se vuelve a buscar la puerta por defecto
    // entre el chequeo y el pulso.
    flip.enabled = true;
    const res = await postEntry({ name: 'Persona 30111333', idNumber: '30111333' });
    assert.equal(res.status, 201, res.text);
    assert.equal(pulses.length, 0, JSON.stringify(pulses));
    assert.notEqual(res.body?.access?.relay?.triggered, true);
    assert.equal((await pendingLocalOpens()).length, 0);
  });

  it('POST /api/guard/attendance/register-entry con lista vacía no pulsa la puerta por defecto', async () => {
    const res = await postAttendance({ name: 'Persona 30111222', idNumber: '30111222' });
    assert.equal(res.status, 201, res.text);
    assert.equal(pulses.length, 0, JSON.stringify(pulses));
    assert.equal((await pendingLocalOpens()).length, 0);
    const saved = await mem.db.collection('entries').get();
    const rows = saved.docs.map((doc) => doc.data()).filter((row) => row.entrySource === 'attendance_alert' && row.idNumber === '30111222');
    assert.ok(rows.length >= 1);
    assert.equal(rows.every((row) => row.relayTriggered !== true), true);
  });

  it('POST /api/guard/attendance/register-entry no pulsa la puerta por defecto si la lista es otra', async () => {
    const res = await postAttendance({ name: 'Persona 30111333', idNumber: '30111333' });
    assert.equal(res.status, 201, res.text);
    await assertDoorNotPulsed('principal');
    assert.equal(pulses.length, 0, JSON.stringify(pulses));
  });
});
