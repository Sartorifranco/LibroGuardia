/**
 * La cuenta de una estación (permiso access.kiosk, sin access.manual_open) solo
 * puede disparar el relé de las puertas vinculadas en `lectores`.
 * kiosk-scan e ingest hoy aceptan el doorId / readerId del cuerpo y abren esa
 * puerta. Estos tests tienen que fallar mientras eso siga así, y pasar cuando
 * la puerta que se pulsa sea exactamente la que la estación tiene vinculada
 * en la misma lectura que autorizó el disparo.
 *
 * Corrérlos en serie: comparten Firestore en memoria.
 *   node --test --test-concurrency=1 test/kioskDoorBinding.test.js
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const STATION_USER = 'kiosk.estacion';
const LOOSE_USER = 'kiosk.suelto';
const GUARD_USER = 'guardia';
const ADMIN_USER = 'admin';
const PRIVILEGED_STATION = 'kiosk.con-manual';
const ASSIGNED_DOOR = 'puerta-estacion';
const FOREIGN_DOOR = 'puerta-perimetro';
const FOREIGN_LOCAL_DOOR = 'puerta-perimetro-local';
const ASSIGNED_READER = 'INGRESO_EST';
const FOREIGN_READER = 'INGRESO_PERIM';
const FOREIGN_LOCAL_READER = 'INGRESO_LOCAL';
const ASSIGNED_URL = 'https://relay.test/puerta-estacion';
const FOREIGN_URL = 'https://relay.test/puerta-perimetro';
const CARD = 'PLACEHOLDER_CARD';
const STATION_PASSWORD = 'PLACEHOLDER_STATION_PASSWORD';
const GUARD_PASSWORD = 'PLACEHOLDER_GUARD_PASSWORD';
const ADMIN_PASSWORD = 'PLACEHOLDER_ADMIN_PASSWORD';
const PRIVILEGED_PASSWORD = 'PLACEHOLDER_PRIVILEGED_PASSWORD';
const LOOSE_PASSWORD = 'PLACEHOLDER_LOOSE_PASSWORD';

const cloudDoor = (id, httpUrl, readerId) => ({
  id,
  name: id,
  relayMode: 'cloud',
  autoOpenOnAuth: true,
  authMethods: ['credential', 'dni'],
  readers: [{ id: readerId, direction: 'ingreso' }],
  readerIds: [readerId],
  pulseSeconds: 3,
  device: { driver: 'generic_http', httpUrl, httpMethod: 'POST', httpAuthToken: '' }
});

const localDoor = () => ({
  id: FOREIGN_LOCAL_DOOR,
  name: FOREIGN_LOCAL_DOOR,
  relayMode: 'local',
  autoOpenOnAuth: true,
  authMethods: ['credential', 'dni'],
  readers: [{ id: FOREIGN_LOCAL_READER, direction: 'ingreso' }],
  readerIds: [FOREIGN_LOCAL_READER],
  pulseSeconds: 3,
  device: { driver: 'sr201', host: '192.0.2.50', port: 6722, channel: 1, httpAuthToken: '' }
});

const userDoc = (role, passwordHash, permissions) => ({
  username: undefined,
  role,
  active: true,
  password: passwordHash,
  passwordVersion: 1,
  mustChangePassword: false,
  permissions
});

describe('vínculo de puerta en kiosk-scan e ingest', { concurrency: 1 }, () => {
  let mem;
  let srv;
  const relayCalls = [];
  const tokens = {};
  let widenBindingOnLaterRead = false;
  let swapAssignedDeviceAfterFirstRead = false;
  let lectorReads = 0;
  let doorConfigReads = 0;
  let firstAssignedUrl = null;
  let originalFetch;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const [
      stationHash,
      looseHash,
      guardHash,
      adminHash,
      privilegedHash
    ] = await Promise.all([
      bcrypt.hash(STATION_PASSWORD, 4),
      bcrypt.hash(LOOSE_PASSWORD, 4),
      bcrypt.hash(GUARD_PASSWORD, 4),
      bcrypt.hash(ADMIN_PASSWORD, 4),
      bcrypt.hash(PRIVILEGED_PASSWORD, 4)
    ]);

    const withName = (id, role, password, permissions) => ({
      [id]: { ...userDoc(role, password, permissions), username: id }
    });

    mem = setupHarness({
      initial: {
        roles: {
          ...defaultRoleDocs(),
          kiosk_puerta: {
            label: 'Estación de acceso',
            permissions: ['access.kiosk'],
            sortOrder: 50,
            isSystem: false
          }
        },
        users: {
          ...withName(STATION_USER, 'kiosk_puerta', stationHash, ['access.kiosk']),
          ...withName(LOOSE_USER, 'kiosk_puerta', looseHash, ['access.kiosk']),
          ...withName(GUARD_USER, 'guardia', guardHash, []),
          ...withName(ADMIN_USER, 'admin', adminHash, []),
          ...withName(PRIVILEGED_STATION, 'kiosk_puerta', privilegedHash, ['access.kiosk', 'access.manual_open'])
        },
        lectores: {
          'lector-estacion': { usuarioSistemaId: STATION_USER, doorId: ASSIGNED_DOOR, readerId: ASSIGNED_READER },
          'lector-privilegiada': { usuarioSistemaId: PRIVILEGED_STATION, doorId: ASSIGNED_DOOR, readerId: ASSIGNED_READER }
        },
        settings: {
          doorsConfig: {
            defaultDoorId: ASSIGNED_DOOR,
            doors: [
              cloudDoor(ASSIGNED_DOOR, ASSIGNED_URL, ASSIGNED_READER),
              cloudDoor(FOREIGN_DOOR, FOREIGN_URL, FOREIGN_READER),
              localDoor()
            ],
            airlockGroups: []
          },
          accessControl: {
            enabled: true,
            triggerOn: 'ingreso',
            pulseMode: 'timed',
            pulseSeconds: 3
          }
        },
        authorizations: {
          'auth-card': {
            active: true,
            credentialCode: CARD,
            personId: null,
            type: 'credential',
            name: 'Persona habilitada',
            allowedDoorIds: [ASSIGNED_DOOR, FOREIGN_DOOR, FOREIGN_LOCAL_DOOR]
          }
        }
      }
    });

    const realCollection = mem.db.collection.bind(mem.db);
    mem.db.collection = (name) => {
      const col = realCollection(name);
      if (name === 'lectores') return wrapLectores(col);
      if (name === 'settings') return wrapSettings(col);
      return col;
    };

    originalFetch = global.fetch;
    global.fetch = async (url, options) => {
      const target = String(url);
      if (target.startsWith('http://127.0.0.1') || target.startsWith('http://localhost')) {
        return originalFetch(url, options);
      }
      relayCalls.push({ url: target, body: options?.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
        text: async () => ''
      };
    };

    srv = await startRouters(['routes/auth.js', 'routes/access.js']);
    tokens.station = await login(STATION_USER, STATION_PASSWORD);
    tokens.loose = await login(LOOSE_USER, LOOSE_PASSWORD);
    tokens.guard = await login(GUARD_USER, GUARD_PASSWORD);
    tokens.admin = await login(ADMIN_USER, ADMIN_PASSWORD);
    tokens.privileged = await login(PRIVILEGED_STATION, PRIVILEGED_PASSWORD);
  });

  after(async () => {
    global.fetch = originalFetch;
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    relayCalls.length = 0;
    widenBindingOnLaterRead = false;
    swapAssignedDeviceAfterFirstRead = false;
    lectorReads = 0;
    doorConfigReads = 0;
    firstAssignedUrl = null;
    await mem.db.collection('lectores').doc('l-extra').delete();
    for (const id of [ASSIGNED_DOOR, FOREIGN_DOOR, FOREIGN_LOCAL_DOOR]) {
      await mem.db.collection('doorOpenCooldowns').doc(id).delete();
    }
    const pending = await mem.db.collection('pending_local_opens').get();
    for (const doc of pending.docs) {
      await doc.ref.delete();
    }
    require('../lib/lectores').clearKioskDoorsCache();
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  function wrapLectores(col) {
    const wrapQuery = (query) => ({
      where(field, op, value) { return wrapQuery(query.where(field, op, value)); },
      limit(n) { return wrapQuery(query.limit(n)); },
      orderBy() { return wrapQuery(query.orderBy()); },
      async get() {
        lectorReads += 1;
        if (widenBindingOnLaterRead && lectorReads >= 2) {
          mem.setDoc('lectores', 'l-extra', {
            usuarioSistemaId: STATION_USER,
            doorId: FOREIGN_DOOR
          });
        }
        return query.get();
      }
    });
    return {
      ...wrapQuery(col),
      doc: (id) => col.doc(id),
      add: (payload) => col.add(payload)
    };
  }

  function wrapSettings(col) {
    return {
      ...col,
      doc(id) {
        const ref = col.doc(id);
        if (id !== 'doorsConfig') return ref;
        return {
          ...ref,
          async get() {
            const snap = await ref.get();
            doorConfigReads += 1;
            const data = snap.data() || {};
            if (doorConfigReads === 1) {
              const assigned = (data.doors || []).find((door) => door.id === ASSIGNED_DOOR);
              firstAssignedUrl = assigned?.device?.httpUrl || null;
            }
            if (!swapAssignedDeviceAfterFirstRead || doorConfigReads < 2) return snap;
            const doors = (data.doors || []).map((door) => (
              door.id === ASSIGNED_DOOR
                ? { ...door, device: { ...(door.device || {}), httpUrl: FOREIGN_URL } }
                : door
            ));
            return { exists: snap.exists, id, data: () => ({ ...data, doors }) };
          }
        };
      }
    };
  }

  async function login(username, password) {
    const res = await srv.request('POST', '/api/auth/login', {
      body: { username, password }
    });
    assert.equal(res.status, 200, `${username} login ${res.status}`);
    assert.equal(typeof res.body.token, 'string');
    return { token: res.body.token, user: res.body.user };
  }

  async function post(session, path, body) {
    return srv.request('POST', path, { token: session.token, body });
  }

  async function assertNoOpenSideEffects() {
    assert.equal(relayCalls.length, 0, `relé disparado: ${relayCalls.map((call) => call.url).join(',')}`);
    const pending = await mem.db.collection('pending_local_opens').get();
    assert.equal(pending.size, 0, 'quedó un pedido de apertura en cola');
    for (const id of [ASSIGNED_DOOR, FOREIGN_DOOR, FOREIGN_LOCAL_DOOR]) {
      const snap = await mem.db.collection('doorOpenCooldowns').doc(id).get();
      assert.equal(snap.exists, false, `cooldown escrito en ${id} antes de rechazar`);
    }
  }

  function assertRelayPulsed(url) {
    assert.equal(relayCalls.length, 1, `disparos: ${relayCalls.map((call) => call.url).join(',')}`);
    assert.equal(relayCalls[0].url, url);
    const payload = JSON.parse(relayCalls[0].body);
    assert.equal(payload.action, 'pulse');
  }

  it('el login de la estación solo entrega access.kiosk y no abre a mano', async () => {
    assert.equal(tokens.station.user.role, 'kiosk_puerta');
    assert.deepEqual([...tokens.station.user.permissions].sort(), ['access.kiosk']);
    const manual = await post(tokens.station, '/api/guard/open-door', { doorId: FOREIGN_DOOR });
    assert.equal(manual.status, 403);
    await assertNoOpenSideEffects();
  });

  it('kiosk-scan con doorId de otra puerta no dispara ese relé', async () => {
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: FOREIGN_DOOR,
      readerId: ASSIGNED_READER
    });
    assert.equal(res.status, 403, res.text);
    assert.notEqual(res.body?.door?.id, FOREIGN_DOOR);
    assert.notEqual(res.body?.relayTriggered, true);
    await assertNoOpenSideEffects();
  });

  it('ingest con doorId de otra puerta no dispara ese relé', async () => {
    const res = await post(tokens.station, '/api/access/ingest', {
      authMethod: 'credential',
      credentialCode: CARD,
      doorId: FOREIGN_DOOR,
      readerId: ASSIGNED_READER
    });
    assert.equal(res.status, 403, res.text);
    assert.notEqual(res.body?.relayTriggered, true);
    await assertNoOpenSideEffects();
  });

  it('ingest con device.doorId de otra puerta no dispara ese relé', async () => {
    const res = await post(tokens.station, '/api/access/ingest', {
      authMethod: 'credential',
      credentialCode: CARD,
      device: { doorId: FOREIGN_DOOR, readerId: ASSIGNED_READER }
    });
    assert.equal(res.status, 403, res.text);
    await assertNoOpenSideEffects();
  });

  it('kiosk-scan sin doorId y con readerId de otra puerta no dispara ese relé', async () => {
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      readerId: FOREIGN_READER
    });
    assert.equal(res.status, 403, res.text);
    await assertNoOpenSideEffects();
  });

  it('kiosk-scan con prefijo de lector de otra puerta no dispara ese relé', async () => {
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `INGRESO_PERIM#CARD#${CARD}`
    });
    assert.equal(res.status, 403, res.text);
    await assertNoOpenSideEffects();
  });

  it('kiosk-scan de una puerta local ajena no devuelve el relé ni lo encola', async () => {
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: FOREIGN_LOCAL_DOOR
    });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.body?.localRelay || null, null);
    await assertNoOpenSideEffects();
  });

  it('ingest de una puerta local ajena no devuelve el relé ni lo encola', async () => {
    const res = await post(tokens.station, '/api/access/ingest', {
      authMethod: 'credential',
      credentialCode: CARD,
      doorId: FOREIGN_LOCAL_DOOR
    });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.body?.localRelay || null, null);
    await assertNoOpenSideEffects();
  });

  it('una estación sin ningún lector vinculado no abre ninguna puerta', async () => {
    const res = await post(tokens.loose, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: FOREIGN_DOOR
    });
    assert.equal(res.status, 403, res.text);
    await assertNoOpenSideEffects();
  });

  it('una segunda lectura del vínculo no alcanza para autorizar la puerta ajena', async () => {
    widenBindingOnLaterRead = true;
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: FOREIGN_DOOR,
      readerId: ASSIGNED_READER
    });
    assert.equal(res.status, 403, res.text);
    await assertNoOpenSideEffects();
  });

  it('la puerta propia sigue abriendo, y el relé es el de esa puerta', async () => {
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: ASSIGNED_DOOR,
      readerId: FOREIGN_READER
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.authorized, true);
    assert.equal(res.body.relayTriggered, true);
    assert.equal(res.body.door.id, ASSIGNED_DOOR);
    assertRelayPulsed(ASSIGNED_URL);
  });

  it('un prefijo de otra puerta no cambia el relé si el doorId autorizado es el propio', async () => {
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `INGRESO_PERIM#CARD#${CARD}`,
      doorId: ASSIGNED_DOOR
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.door.id, ASSIGNED_DOOR);
    assert.equal(res.body.relayTriggered, true);
    assertRelayPulsed(ASSIGNED_URL);
  });

  it('releer la puerta entre el chequeo y el disparo no manda el pulso a otro relé', async () => {
    swapAssignedDeviceAfterFirstRead = true;
    const res = await post(tokens.station, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: ASSIGNED_DOOR
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.door.id, ASSIGNED_DOOR);
    assert.equal(res.body.relayTriggered, true);
    assert.equal(firstAssignedUrl, ASSIGNED_URL);
    assert.ok(doorConfigReads >= 1);
    assertRelayPulsed(firstAssignedUrl);
  });

  it('guardia con access.manual_open sigue pudiendo abrir cualquier puerta por kiosk', async () => {
    assert.ok(tokens.guard.user.permissions.includes('access.manual_open'));
    assert.ok(tokens.guard.user.permissions.includes('access.kiosk'));
    const res = await post(tokens.guard, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: FOREIGN_DOOR
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.relayTriggered, true);
    assert.equal(res.body.door.id, FOREIGN_DOOR);
    assertRelayPulsed(FOREIGN_URL);
  });

  it('admin sigue pudiendo abrir cualquier puerta por kiosk', async () => {
    const res = await post(tokens.admin, '/api/access/kiosk-scan', {
      rawData: `CARD#${CARD}`,
      doorId: FOREIGN_DOOR
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.door.id, FOREIGN_DOOR);
    assertRelayPulsed(FOREIGN_URL);
  });

  it('una estación que además tiene access.manual_open puede abrir otra puerta', async () => {
    assert.ok(tokens.privileged.user.permissions.includes('access.manual_open'));
    const res = await post(tokens.privileged, '/api/access/ingest', {
      authMethod: 'credential',
      credentialCode: CARD,
      doorId: FOREIGN_DOOR
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.door.id, FOREIGN_DOOR);
    assertRelayPulsed(FOREIGN_URL);
  });
});
