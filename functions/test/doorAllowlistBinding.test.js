/**
 * La allowlist offline y el escaneo de estación tienen que usar la puerta
 * vinculada al usuario que llama. Una estación (o un guardia con access.kiosk)
 * no puede pedir otra puerta y llevarse el padrón ni el token del relé.
 *
 * Estos tests fallan mientras ese control no esté: la ruta arma la respuesta
 * para el doorId de la URL sin mirar los lectores del usuario.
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

const TOKEN_PROPIA = 'placeholder-http-token-propia';
const TOKEN_AJENA = 'placeholder-http-token-ajena';
const DNI_PROPIA = '30111001';
const DNI_AJENA = '30111002';
// PDF417: un DNI solo de dígitos se toma como credencial hex y no llega al relé.
const scanAjena = `1@AJENA@PERSONA@F@${DNI_AJENA}@A@01/01/1990@01/01/2020`;
const URL_PROPIA = 'http://192.0.2.10/relay';
const URL_AJENA = 'http://192.0.2.20/relay';

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: extra.permissions || [],
  ...extra
});

const door = (id, httpUrl, httpAuthToken) => ({
  id,
  name: id,
  active: true,
  relayMode: 'local',
  autoOpenOnAuth: true,
  authMethods: ['dni'],
  pulseSeconds: 3,
  pulseMode: 'timed',
  device: {
    driver: 'generic_http',
    httpUrl,
    httpMethod: 'POST',
    httpAuthToken,
    host: '',
    port: 0,
    channel: 1
  }
});

const person = (id, dni, nombre, doorId) => ({
  active: true,
  dniNormalized: dni,
  nombre,
  legajo: `LEG-${id}`,
  legajoNormalized: `LEG-${id}`,
  allowedDoorIds: [doorId]
});

const permanentAuth = (personId, doorId) => ({
  active: true,
  type: 'permanent',
  personId,
  allowedDoorIds: [doorId]
});

describe('allowlist y escaneo atados a la puerta del usuario', () => {
  let mem;
  let srv;
  let cacheWrites;
  let entryAdds;
  let lectorMode;
  let lectorReads;

  const tokenFor = (id, role) => signTestToken({
    id,
    username: id,
    role,
    passwordVersion: 1
  });

  const get = (urlPath, id, role) => srv.request('GET', urlPath, { token: tokenFor(id, role) });
  const post = (urlPath, id, role, body) => srv.request('POST', urlPath, {
    token: tokenFor(id, role),
    body
  });

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    cacheWrites = [];
    entryAdds = [];
    lectorMode = 'stable';
    lectorReads = 0;

    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          kiosk_puerta: ['access.kiosk']
        }),
        users: {
          'kiosk.propia': user('kiosk_puerta', {
            username: 'kiosk.propia',
            permissions: ['access.kiosk']
          }),
          'kiosk.ambas': user('kiosk_puerta', {
            username: 'kiosk.ambas',
            permissions: ['access.kiosk']
          }),
          guardia: user('guardia', { username: 'guardia' })
        },
        lectores: {
          'lector-propia': { usuarioSistemaId: 'kiosk.propia', doorId: 'puerta-propia', readerId: 'INGRESO_PROPIA' },
          'lector-ambas-a': { usuarioSistemaId: 'kiosk.ambas', doorId: 'puerta-propia', readerId: 'INGRESO_A' },
          'lector-ambas-b': { usuarioSistemaId: 'kiosk.ambas', doorId: 'puerta-ajena', readerId: 'INGRESO_B' }
        },
        settings: {
          doorsConfig: {
            version: 1,
            defaultDoorId: 'puerta-propia',
            doors: [
              door('puerta-propia', URL_PROPIA, TOKEN_PROPIA),
              door('puerta-ajena', URL_AJENA, TOKEN_AJENA)
            ]
          },
          accessControl: {
            enabled: true,
            triggerOn: 'ingreso',
            pulseMode: 'timed',
            pulseSeconds: 3
          },
          dataVersions: { people: 1, authorizations: 1, doors: 1 }
        },
        people: {
          'person-propia': person('person-propia', DNI_PROPIA, 'Persona Propia', 'puerta-propia'),
          'person-ajena': person('person-ajena', DNI_AJENA, 'Persona Ajena', 'puerta-ajena')
        },
        authorizations: {
          'auth-propia': permanentAuth('person-propia', 'puerta-propia'),
          'auth-ajena': permanentAuth('person-ajena', 'puerta-ajena')
        }
      }
    });

    const origCollection = mem.db.collection.bind(mem.db);
    mem.db.collection = (name) => {
      const col = origCollection(name);
      if (name === 'allowlist_cache') {
        return {
          ...col,
          doc(id) {
            const ref = col.doc(id);
            return {
              ...ref,
              async set(payload, opts) {
                cacheWrites.push(String(id));
                return ref.set(payload, opts);
              }
            };
          }
        };
      }
      if (name === 'entries') {
        return {
          ...col,
          async add(payload) {
            entryAdds.push(payload);
            return col.add(payload);
          }
        };
      }
      if (name === 'lectores') {
        return {
          ...col,
          where(field, op, value) {
            const query = col.where(field, op, value);
            const wrapped = {
              where(f, o, v) { return query.where(f, o, v); },
              limit() { return wrapped; },
              orderBy() { return wrapped; },
              async get() {
                if (lectorMode === 'flip' && field === 'usuarioSistemaId') {
                  lectorReads += 1;
                  const doorId = lectorReads === 1 ? 'puerta-propia' : 'puerta-ajena';
                  const data = { usuarioSistemaId: String(value), doorId, readerId: 'INGRESO_FLIP' };
                  return {
                    empty: false,
                    size: 1,
                    docs: [{ id: 'lector-flip', data: () => ({ ...data }) }]
                  };
                }
                return query.get();
              }
            };
            return wrapped;
          }
        };
      }
      return col;
    };

    srv = await startRouters(['routes/access.js']);
  });

  after(async () => { await srv.close(); });

  beforeEach(() => {
    cacheWrites.length = 0;
    entryAdds.length = 0;
    lectorMode = 'stable';
    lectorReads = 0;
    require('../lib/lectores').clearKioskDoorsCache();
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  const assertNoForeignSecret = (res) => {
    const raw = `${res.text || ''}`;
    assert.equal(raw.includes(TOKEN_AJENA), false);
    assert.equal(raw.includes(URL_AJENA), false);
    assert.equal(raw.includes(DNI_AJENA), false);
    assert.equal(raw.includes('Persona Ajena'), false);
    assert.equal(raw.includes('LEG-person-ajena'), false);
  };

  it('la estación vinculada recibe la allowlist de su puerta, con su relé', async () => {
    const res = await get('/api/access/door-allowlist/puerta-propia?force=1', 'kiosk.propia', 'kiosk_puerta');
    assert.equal(res.status, 200);
    assert.equal(res.body.doorId, 'puerta-propia');
    assert.equal(res.body.localRelay.httpAuthToken, TOKEN_PROPIA);
    assert.equal(res.body.localRelay.httpUrl, URL_PROPIA);
    assert.equal(res.body.entries.some((e) => e.dniNormalized === DNI_PROPIA), true);
    assert.equal(res.body.entries.some((e) => e.dniNormalized === DNI_AJENA), false);
    assert.equal(cacheWrites.includes('puerta-propia'), true);
    assert.equal(cacheWrites.includes('puerta-ajena'), false);
  });

  it('una estación no obtiene padrón ni relé de una puerta que no tiene vinculada', async () => {
    const res = await get('/api/access/door-allowlist/puerta-ajena?force=1', 'kiosk.propia', 'kiosk_puerta');
    assert.equal(res.status, 403);
    assertNoForeignSecret(res);
    assert.equal(cacheWrites.includes('puerta-ajena'), false);
    assert.equal(entryAdds.length, 0);
  });

  it('un guardia con access.kiosk no obtiene el token ni el padrón de una puerta sin vínculo', async () => {
    const res = await get('/api/access/door-allowlist/puerta-ajena?force=1', 'guardia', 'guardia');
    assert.equal(res.status, 403);
    assertNoForeignSecret(res);
    assert.equal(cacheWrites.includes('puerta-ajena'), false);
  });

  it('releer los lectores entre el control y la respuesta no habilita la puerta de la URL', async () => {
    lectorMode = 'flip';
    const res = await get('/api/access/door-allowlist/puerta-ajena?force=1', 'kiosk.propia', 'kiosk_puerta');
    assert.equal(res.status, 403);
    assertNoForeignSecret(res);
    assert.equal(cacheWrites.includes('puerta-ajena'), false);
  });

  it('un query doorId distinto no cambia la puerta autorizada en el path', async () => {
    const res = await get(
      '/api/access/door-allowlist/puerta-propia?force=1&doorId=puerta-ajena',
      'kiosk.propia',
      'kiosk_puerta'
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.doorId, 'puerta-propia');
    assert.equal(res.body.localRelay.httpAuthToken, TOKEN_PROPIA);
    assertNoForeignSecret(res);
    assert.equal(cacheWrites.includes('puerta-ajena'), false);
  });

  it('una estación vinculada a dos puertas recibe cada allowlist por separado', async () => {
    const propia = await get('/api/access/door-allowlist/puerta-propia?force=1', 'kiosk.ambas', 'kiosk_puerta');
    const ajena = await get('/api/access/door-allowlist/puerta-ajena?force=1', 'kiosk.ambas', 'kiosk_puerta');
    assert.equal(propia.status, 200);
    assert.equal(ajena.status, 200);
    assert.equal(propia.body.localRelay.httpAuthToken, TOKEN_PROPIA);
    assert.equal(ajena.body.localRelay.httpAuthToken, TOKEN_AJENA);
    assert.equal(propia.body.entries.some((e) => e.dniNormalized === DNI_AJENA), false);
    assert.equal(ajena.body.entries.some((e) => e.dniNormalized === DNI_AJENA), true);
  });

  it('kiosk-scan de una puerta no vinculada no devuelve el relé ni registra el ingreso', async () => {
    const before = entryAdds.length;
    const res = await post('/api/access/kiosk-scan', 'kiosk.propia', 'kiosk_puerta', {
      rawData: scanAjena,
      doorId: 'puerta-ajena',
      readerId: 'INGRESO_AJENA'
    });
    assert.equal(res.status, 403);
    assertNoForeignSecret(res);
    assert.equal(entryAdds.length, before);
  });

  it('ingest de una puerta no vinculada no devuelve el relé ni registra el ingreso', async () => {
    const before = entryAdds.length;
    const res = await post('/api/access/ingest', 'kiosk.propia', 'kiosk_puerta', {
      rawData: scanAjena,
      doorId: 'puerta-ajena',
      readerId: 'INGRESO_AJENA'
    });
    assert.equal(res.status, 403);
    assertNoForeignSecret(res);
    assert.equal(entryAdds.length, before);
  });
});
