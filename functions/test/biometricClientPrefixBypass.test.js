/**
 * Un id biométrico enviado por el cliente (kiosco, guardia o ingest) no es
 * prueba de que un lector haya coincidido la huella o el rostro.
 * Estos tests fallan mientras el servidor trate ese id como identidad ya leída
 * y, si la persona está habilitada, la registre como autorizada y pulse el relé.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const PERSON_ID = 'person-bio';
const BIO_ID = '42';
const BIO_DOOR = 'puerta-bio';
const LOCAL_DOOR = 'puerta-local';
const CARD_DOOR = 'puerta-tarjeta';
const CARD_CODE = 'ABC123';
const ENROLLED_READER = 'lector-bio';

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

const door = (extra) => ({
  name: extra.id,
  active: true,
  autoOpenOnAuth: true,
  kioskEnabled: true,
  manualOpenAllowed: false,
  pulseSeconds: 3,
  readers: [{ id: extra.readerId, direction: 'ingreso' }],
  readerIds: [extra.readerId],
  ...extra
});

const initialData = () => ({
  roles: defaultRoleDocs({
    kiosk_puerta: ['access.kiosk']
  }),
  users: {
    'kiosk.p1': user('kiosk_puerta', {
      username: 'kiosk.p1',
      permissions: ['access.kiosk']
    })
  },
  settings: {
    doorsConfig: {
      defaultDoorId: BIO_DOOR,
      doors: [
        door({
          id: BIO_DOOR,
          name: 'Puerta biométrica',
          readerId: ENROLLED_READER,
          relayMode: 'cloud',
          authMethods: ['biometric'],
          device: {
            driver: 'generic_http',
            httpUrl: 'https://relay.example/bio',
            httpMethod: 'POST'
          }
        }),
        door({
          id: LOCAL_DOOR,
          name: 'Puerta biométrica local',
          readerId: 'lector-local',
          relayMode: 'local',
          authMethods: ['biometric', 'face'],
          device: {
            driver: 'sr201',
            host: '192.168.0.38',
            channel: 1,
            port: 6722
          }
        }),
        door({
          id: CARD_DOOR,
          name: 'Puerta tarjeta',
          readerId: 'lector-tarjeta',
          relayMode: 'cloud',
          authMethods: ['credential'],
          device: {
            driver: 'generic_http',
            httpUrl: 'https://relay.example/tarjeta',
            httpMethod: 'POST'
          }
        })
      ]
    },
    accessControl: {
      enabled: true,
      triggerOn: 'ingreso',
      pulseMode: 'timed',
      pulseSeconds: 3,
      denyMessage: 'Acceso denegado'
    }
  },
  people: {
    [PERSON_ID]: {
      name: 'Ana Biometrica',
      nombre: 'Ana Biometrica',
      active: true,
      biometricExternalId: BIO_ID,
      dniNormalized: '30111999',
      idNumberNormalized: '30111999',
      allowedDoorIds: [BIO_DOOR, LOCAL_DOOR]
    }
  },
  authorizations: {
    'auth-bio': {
      personId: PERSON_ID,
      active: true,
      type: 'permanent',
      name: 'Ana Biometrica',
      allowedDoorIds: [BIO_DOOR, LOCAL_DOOR]
    },
    'auth-card': {
      personId: null,
      active: true,
      type: 'credential',
      credentialCode: CARD_CODE,
      name: 'Tarjeta Test',
      allowedDoorIds: [CARD_DOOR]
    }
  }
});

const PREFIXES = [
  `BIO#${BIO_ID}`,
  `bio#${BIO_ID}`,
  `  BIO#${BIO_ID}  `,
  `HUELLA:${BIO_ID}`,
  `FACE ${BIO_ID}`,
  `ROSTRO-${BIO_ID}`,
  `FP#${BIO_ID}`,
  `huella#${BIO_ID}`,
  `face#${BIO_ID}`
];

describe('id biométrico del cliente no abre la puerta', { concurrency: false }, () => {
  let mem;
  let srv;
  let processKioskScan;
  let fetchCalls;
  let originalFetch;
  const token = () => signTestToken({ id: 'kiosk.p1', role: 'kiosk_puerta' });

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({ initial: initialData() });
    processKioskScan = require('../accessControl').processKioskScan;
    srv = await startRouters(['routes/access.js']);
    originalFetch = global.fetch;
    fetchCalls = [];
    global.fetch = async (url, opts) => {
      const target = String(url);
      if (target.startsWith('http://127.0.0.1') || target.startsWith('http://localhost')) {
        return originalFetch(url, opts);
      }
      fetchCalls.push({ url: target, method: opts?.method || 'GET' });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
        text: async () => ''
      };
    };
  });

  after(async () => {
    global.fetch = originalFetch;
    if (srv) await srv.close();
  });

  beforeEach(async () => {
    fetchCalls.length = 0;
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
    for (const id of [BIO_DOOR, LOCAL_DOOR, CARD_DOOR]) {
      await mem.db.collection('doorOpenCooldowns').doc(id).delete();
    }
  });

  const authorizedBioEntries = async () => {
    const snap = await mem.db.collection('entries').get();
    return snap.docs
      .map((doc) => doc.data())
      .filter((row) => row && row.authorized === true && row.personId === PERSON_ID);
  };

  const doorOpensFor = async (doorId) => {
    const snap = await mem.db.collection('accessEvents').get();
    return snap.docs
      .map((doc) => doc.data())
      .filter((row) => row && row.doorId === doorId && (row.type === 'door_open' || row.relayTriggered === true));
  };

  const assertRejected = async (res, label) => {
    const problems = [];
    if (res?.authorized === true) problems.push('authorized=true');
    if (res?.relayTriggered === true) problems.push('relayTriggered=true');
    if (res?.localRelay) problems.push('devolvió localRelay para que el cliente pulse');
    if (fetchCalls.length > 0) {
      const pulsed = fetchCalls.map((call) => call.url);
      problems.push(`disparó el relé HTTP (${pulsed.join(', ')})`);
      const doorId = res?.door?.id;
      if (doorId === BIO_DOOR && pulsed.some((url) => url !== 'https://relay.example/bio')) {
        problems.push('el relé pulsado no es el de la puerta que figura en la respuesta');
      }
      if (doorId === LOCAL_DOOR) problems.push('la puerta local no debe disparar un relé HTTP');
      if (doorId && doorId !== BIO_DOOR && doorId !== LOCAL_DOOR) {
        problems.push('la respuesta nombra una puerta que este pedido no debía abrir');
      }
    }
    const entries = await authorizedBioEntries();
    if (entries.length > 0) problems.push(`registró ${entries.length} ingreso(s) autorizado(s) de la persona`);
    const opens = [
      ...(await doorOpensFor(BIO_DOOR)),
      ...(await doorOpensFor(LOCAL_DOOR))
    ];
    if (opens.length > 0) problems.push('quedó un evento de apertura de la puerta biométrica');
    assert.equal(
      problems.length,
      0,
      `${label}: el id biométrico lo mandó el cliente, sin una coincidencia del lector. ${problems.join('; ')}`
    );
  };

  const wipeGrantSideEffects = async () => {
    const entries = await mem.db.collection('entries').get();
    for (const doc of entries.docs) {
      if (doc.data()?.personId === PERSON_ID) await doc.ref.delete();
    }
    const events = await mem.db.collection('accessEvents').get();
    for (const doc of events.docs) {
      const row = doc.data() || {};
      if (row.doorId === BIO_DOOR || row.doorId === LOCAL_DOOR || row.personId === PERSON_ID) {
        await doc.ref.delete();
      }
    }
  };

  it('una credencial de tarjeta en una puerta de credencial sigue abriendo', async () => {
    const res = await processKioskScan({
      rawData: `CARD#${CARD_CODE}`,
      username: 'kiosk.p1',
      doorId: CARD_DOOR,
      readerId: 'lector-tarjeta'
    });
    assert.equal(res.authorized, true);
    assert.equal(res.door.id, CARD_DOOR);
    assert.equal(res.relayTriggered, true);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://relay.example/tarjeta');
    assert.equal(await authorizedBioEntries().then((rows) => rows.length), 0);
  });

  it('el DNI de esa persona no pasa en una puerta solo biométrica', async () => {
    const res = await processKioskScan({
      rawData: '30111999',
      username: 'kiosk.p1',
      doorId: BIO_DOOR,
      readerId: ENROLLED_READER
    });
    assert.equal(res.authorized, false);
    assert.equal(fetchCalls.length, 0);
    assert.equal((await authorizedBioEntries()).length, 0);
  });

  it('la cuenta de kiosco no puede abrir la puerta a mano', async () => {
    const res = await srv.request('POST', '/api/guard/open-door', {
      token: token(),
      body: { doorId: BIO_DOOR, reason: 'prueba' }
    });
    assert.equal(res.status, 403);
    assert.equal(fetchCalls.length, 0);
  });

  for (const rawData of PREFIXES) {
    it(`processKioskScan rechaza ${JSON.stringify(rawData)} aunque el lector de la puerta esté en el pedido`, async () => {
      await wipeGrantSideEffects();
      const res = await processKioskScan({
        rawData,
        username: 'kiosk.p1',
        doorId: BIO_DOOR,
        readerId: ENROLLED_READER
      });
      await assertRejected(res, JSON.stringify(rawData));
    });
  }

  it('processKioskScan rechaza el prefijo de lector seguido del id biométrico', async () => {
    await wipeGrantSideEffects();
    const res = await processKioskScan({
      rawData: `INGRESO_BIO#BIO#${BIO_ID}`,
      username: 'kiosk.p1',
      doorId: null,
      readerId: 'default'
    });
    await assertRejected(res, 'INGRESO_BIO#BIO#');
  });

  it('en modo local no devuelve los datos para que el puente pulse', async () => {
    await wipeGrantSideEffects();
    const res = await processKioskScan({
      rawData: `BIO#${BIO_ID}`,
      username: 'kiosk.p1',
      doorId: LOCAL_DOOR,
      readerId: 'lector-local'
    });
    await assertRejected(res, 'modo local');
  });

  it('el lector de guardia tampoco registra a la persona como autorizada', async () => {
    await wipeGrantSideEffects();
    const res = await processKioskScan({
      rawData: `FACE#${BIO_ID}`,
      username: 'kiosk.p1',
      doorId: BIO_DOOR,
      readerId: 'guard-desk'
    });
    await assertRejected(res, 'guard-desk');
  });

  const assertHttpRejected = async (res, label) => {
    assert.ok(res.status < 500, `${label}: ${res.status} ${res.text}`);
    const body = res.status >= 400 ? { authorized: false } : res.body;
    await assertRejected(body, label);
  };

  it('POST /api/access/kiosk-scan sigue aceptando una tarjeta en su puerta', async () => {
    const res = await srv.request('POST', '/api/access/kiosk-scan', {
      token: token(),
      body: {
        rawData: `CARD#${CARD_CODE}`,
        doorId: CARD_DOOR,
        readerId: 'lector-tarjeta'
      }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.authorized, true);
    assert.equal(res.body.door.id, CARD_DOOR);
    assert.equal(res.body.relayTriggered, true);
    assert.ok(fetchCalls.some((call) => call.url === 'https://relay.example/tarjeta'));
    assert.equal(fetchCalls.some((call) => call.url === 'https://relay.example/bio'), false);
  });

  it('POST /api/access/kiosk-scan con BIO# no autoriza ni pulsa', async () => {
    await wipeGrantSideEffects();
    const res = await srv.request('POST', '/api/access/kiosk-scan', {
      token: token(),
      body: {
        rawData: `BIO#${BIO_ID}`,
        doorId: BIO_DOOR,
        readerId: ENROLLED_READER
      }
    });
    await assertHttpRejected(res, 'kiosk-scan BIO#');
  });

  it('POST /api/access/kiosk-scan sin doorId usa la puerta por defecto y tampoco abre', async () => {
    await wipeGrantSideEffects();
    const res = await srv.request('POST', '/api/access/kiosk-scan', {
      token: token(),
      body: { rawData: `HUELLA#${BIO_ID}`, readerId: 'default' }
    });
    await assertHttpRejected(res, 'kiosk-scan sin doorId');
  });

  it('POST /api/access/ingest con rawData FACE# no autoriza ni pulsa', async () => {
    await wipeGrantSideEffects();
    const res = await srv.request('POST', '/api/access/ingest', {
      token: token(),
      body: {
        rawData: `FACE#${BIO_ID}`,
        doorId: BIO_DOOR,
        readerId: ENROLLED_READER,
        vendor: 'zkteco'
      }
    });
    await assertHttpRejected(res, 'ingest rawData');
  });

  const ingestBodies = [
    {
      label: 'authMethod biometric + biometricExternalId',
      body: {
        authMethod: 'biometric',
        biometricExternalId: BIO_ID,
        doorId: BIO_DOOR,
        readerId: ENROLLED_READER
      }
    },
    {
      label: 'method fingerprint + externalId',
      body: {
        method: 'fingerprint',
        externalId: BIO_ID,
        doorId: BIO_DOOR,
        readerId: ENROLLED_READER
      }
    },
    {
      label: 'authMethod face + identity.biometricExternalId',
      body: {
        authMethod: 'face',
        identity: { biometricExternalId: BIO_ID },
        doorId: BIO_DOOR,
        readerId: ENROLLED_READER
      }
    },
    {
      label: 'authMethod huella + device.doorId',
      body: {
        authMethod: 'huella',
        biometricExternalId: BIO_ID,
        device: { doorId: BIO_DOOR, readerId: ENROLLED_READER, authMethod: 'biometric' }
      }
    },
    {
      label: 'authMethod rostro',
      body: {
        authMethod: 'rostro',
        biometricExternalId: BIO_ID,
        doorId: LOCAL_DOOR,
        readerId: 'lector-local'
      }
    }
  ];

  for (const spec of ingestBodies) {
    it(`POST /api/access/ingest rechaza ${spec.label}`, async () => {
      await wipeGrantSideEffects();
      const res = await srv.request('POST', '/api/access/ingest', {
        token: token(),
        body: spec.body
      });
      await assertHttpRejected(res, spec.label);
    });
  }
});
