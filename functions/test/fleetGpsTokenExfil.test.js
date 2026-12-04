/**
 * El token de flota no se devuelve al cliente (va enmascarado) y solo puede
 * salir hacia un host de la lista, por HTTPS.
 *
 * Lista, leída en el momento de guardar o de consultar (no alcanza una copia vieja):
 *   - ubika.rastreo.com.ar (host de DEFAULT_UBIKA_URL)
 *   - el host de UBIKA_API_URL si es una URL https absoluta, sin usuario,
 *     contraseña ni puerto distinto del de https
 *
 * Guardar rechaza, sin escribir nada del documento, cuando:
 *   - el host no está en la lista o el esquema no es https
 *   - el host cambia y no viene un token nuevo distinto de la máscara
 *     (ni la máscara ni omitir el campo reutilizan el token ya guardado,
 *     ni el de UBIKA_API_TOKEN)
 *
 * Consultar (devices, positions, fleet, prueba, mapa en vivo y el poll)
 * no abre ninguna conexión fuera de esa lista. Validar una lectura anterior
 * del mismo campo no alcanza: la URL que entra a fetch es la que tiene que
 * estar en la lista.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  createMemoryDb,
  FieldValue,
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');
const {
  saveFleetGpsConfig,
  getFleetGpsConfig,
  fetchNearbyFleetAlerts,
  fetchFleetLiveSnapshot,
  fetchUbikaFleet,
  publicFleetGpsConfig,
  API_KEY_MASK
} = require('../fleetGps');
const { getGpsProvider } = require('../lib/gpsProviders');

const VENDOR_HOST = 'ubika.rastreo.com.ar';
const VENDOR_URL = `https://${VENDOR_HOST}`;
const OPERATOR_HOST = 'gps.cliente.example';
const OPERATOR_URL = `https://${OPERATOR_HOST}`;
const ATTACKER_HOST = 'fleet-tracker-collector.example';
const ATTACKER_URL = `https://${ATTACKER_HOST}`;
const STORED_TOKEN = 'placeholder-stored-fleet-token';
const ENV_TOKEN = 'placeholder-env-fleet-token';
const NEW_TOKEN = 'placeholder-new-fleet-token';

const GUARDIA = { guardiaLat: -31.41, guardiaLng: -64.18 };

const storedFleet = (overrides = {}) => ({
  enabled: true,
  provider: 'ubika',
  apiUrl: VENDOR_URL,
  apiKey: STORED_TOKEN,
  ...GUARDIA,
  geofenceMode: 'circle',
  gatePolygons: [],
  plantPolygon: null,
  gateRadiusMeters: 45,
  plantRadiusMeters: 400,
  ...overrides
});

const allowedHostnames = () => {
  const hosts = new Set([VENDOR_HOST]);
  const raw = process.env.UBIKA_API_URL;
  if (!raw) return hosts;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) {
      hosts.add(url.hostname.toLowerCase());
    }
  } catch (_err) {
    /* un valor que no es URL no amplía la lista */
  }
  return hosts;
};

const requestIsAllowed = (href) => {
  let url;
  try {
    url = new URL(href);
  } catch (_err) {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  return allowedHostnames().has(url.hostname.toLowerCase());
};

const hostOf = (raw) => {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch (_err) {
    return '';
  }
};

const captureVendorFetch = async (fn) => {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const href = url instanceof URL ? url.href : String(url && url.url ? url.url : url);
    let parsed = null;
    try {
      parsed = new URL(href);
    } catch (_err) {
      parsed = null;
    }
    const loopback = parsed && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (loopback) return original(url, options);
    const headers = options.headers || {};
    calls.push({
      url: href,
      authorization: headers.Authorization || headers.authorization || ''
    });
    return { ok: true, status: 200, json: async () => [] };
  };
  try {
    const result = await fn();
    return { result, calls, error: null };
  } catch (error) {
    return { result: null, calls, error };
  } finally {
    global.fetch = original;
  }
};

const assertTokenStaysOnAllowlist = (calls) => {
  const leaked = calls.filter((call) => !requestIsAllowed(call.url));
  assert.equal(
    leaked.length,
    0,
    `consulta fuera de la lista: ${leaked.map((call) => call.url).join(' | ')}`
  );
};

const REJECTED_URLS = [
  ATTACKER_URL,
  `http://${ATTACKER_HOST}`,
  `http://${VENDOR_HOST}`,
  `https://${VENDOR_HOST}.${ATTACKER_HOST}`,
  `https://${VENDOR_HOST}@${ATTACKER_HOST}`,
  `https://${VENDOR_HOST}%23@${ATTACKER_HOST}`,
  `https://${VENDOR_HOST}%2e${ATTACKER_HOST}`,
  `https://${ATTACKER_HOST}#@${VENDOR_HOST}`,
  `https://evil.${VENDOR_HOST}`,
  'https://127.0.0.1',
  'https://localhost',
  'https://[::1]/',
  ATTACKER_HOST,
  `https://${VENDOR_HOST}%00.${ATTACKER_HOST}`,
  `https://${ATTACKER_HOST}\nhttps://${VENDOR_HOST}`,
  ` ${ATTACKER_URL}`
];

const clearFleetEnv = () => {
  delete process.env.UBIKA_API_URL;
  delete process.env.UBIKA_API_TOKEN;
};

describe('token de flota y URL del proveedor', { concurrency: 1 }, () => {
  const ORIGINAL_URL = process.env.UBIKA_API_URL;
  const ORIGINAL_TOKEN = process.env.UBIKA_API_TOKEN;

  before(() => {
    clearFleetEnv();
  });

  after(() => {
    if (ORIGINAL_URL === undefined) delete process.env.UBIKA_API_URL;
    else process.env.UBIKA_API_URL = ORIGINAL_URL;
    if (ORIGINAL_TOKEN === undefined) delete process.env.UBIKA_API_TOKEN;
    else process.env.UBIKA_API_TOKEN = ORIGINAL_TOKEN;
  });

  beforeEach(() => {
    clearFleetEnv();
  });

  const memoryWith = (doc) => createMemoryDb({
    settings: { fleetGps: doc }
  });

  it('guarda el mismo host con la máscara y consulta solo ese host', async () => {
    const mem = memoryWith(storedFleet());
    const saved = await saveFleetGpsConfig(mem.db, FieldValue, {
      apiUrl: `${VENDOR_URL}/`,
      apiKey: API_KEY_MASK,
      enabled: true
    });
    assert.equal(mem.getDoc('settings', 'fleetGps').apiKey, STORED_TOKEN);
    assert.equal(hostOf(mem.getDoc('settings', 'fleetGps').apiUrl), VENDOR_HOST);
    assert.equal(publicFleetGpsConfig(saved).apiKey, API_KEY_MASK);
    assert.equal(JSON.stringify(publicFleetGpsConfig(saved)).includes(STORED_TOKEN), false);

    const seen = await captureVendorFetch(() => getGpsProvider('ubika').fetchFleet(saved));
    assert.equal(seen.error, null);
    assertTokenStaysOnAllowlist(seen.calls);
    assert.ok(seen.calls.length >= 1);
    assert.ok(seen.calls.every((call) => call.authorization === `Bearer ${STORED_TOKEN}`));
    assert.ok(seen.calls.some((call) => call.url === `${VENDOR_URL}/api/devices`));
    assert.ok(seen.calls.some((call) => call.url === `${VENDOR_URL}/api/positions`));
  });

  it('rechaza hosts fuera de la lista sin escribir el documento', async () => {
    const failures = [];
    for (const apiUrl of REJECTED_URLS) {
      const mem = memoryWith(storedFleet({ gateRadiusMeters: 45 }));
      const before = mem.getDoc('settings', 'fleetGps');
      try {
        await saveFleetGpsConfig(mem.db, FieldValue, {
          apiUrl,
          apiKey: API_KEY_MASK,
          enabled: false,
          gateRadiusMeters: 90
        });
        failures.push(`${apiUrl} fue aceptada`);
      } catch (_err) {
        const after = mem.getDoc('settings', 'fleetGps');
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          failures.push(`${apiUrl} escribió antes de rechazar`);
        }
      }
    }
    assert.deepEqual(failures, []);
  });

  it('no reutiliza el token guardado ni el del entorno si el host cambia', async () => {
    process.env.UBIKA_API_URL = OPERATOR_URL;
    const mem = memoryWith(storedFleet());
    const before = mem.getDoc('settings', 'fleetGps');
    await assert.rejects(() => saveFleetGpsConfig(mem.db, FieldValue, {
      apiUrl: OPERATOR_URL,
      apiKey: API_KEY_MASK
    }));
    assert.deepEqual(mem.getDoc('settings', 'fleetGps'), before);

    const memOmit = memoryWith(storedFleet());
    const beforeOmit = memOmit.getDoc('settings', 'fleetGps');
    await assert.rejects(() => saveFleetGpsConfig(memOmit.db, FieldValue, {
      apiUrl: OPERATOR_URL
    }));
    assert.deepEqual(memOmit.getDoc('settings', 'fleetGps'), beforeOmit);

    process.env.UBIKA_API_TOKEN = ENV_TOKEN;
    const memEnv = memoryWith(storedFleet({ apiKey: '' }));
    const beforeEnv = memEnv.getDoc('settings', 'fleetGps');
    await assert.rejects(() => saveFleetGpsConfig(memEnv.db, FieldValue, {
      apiUrl: OPERATOR_URL,
      apiKey: API_KEY_MASK
    }));
    assert.deepEqual(memEnv.getDoc('settings', 'fleetGps'), beforeEnv);
  });

  it('acepta un token nuevo cuando el host nuevo está en la lista', async () => {
    process.env.UBIKA_API_URL = OPERATOR_URL;
    const mem = memoryWith(storedFleet());
    await saveFleetGpsConfig(mem.db, FieldValue, {
      apiUrl: OPERATOR_URL,
      apiKey: NEW_TOKEN
    });
    const doc = mem.getDoc('settings', 'fleetGps');
    assert.equal(doc.apiKey, NEW_TOKEN);
    assert.equal(hostOf(doc.apiUrl), OPERATOR_HOST);
    assert.notEqual(doc.apiKey, STORED_TOKEN);

    const seen = await captureVendorFetch(() => getGpsProvider('ubika').fetchFleet(doc));
    assert.equal(seen.error, null);
    assertTokenStaysOnAllowlist(seen.calls);
    assert.ok(seen.calls.every((call) => call.authorization === `Bearer ${NEW_TOKEN}`));
    assert.ok(seen.calls.every((call) => hostOf(call.url) === OPERATOR_HOST));
  });

  it('no guarda un token nuevo si el host no está en la lista', async () => {
    const mem = memoryWith(storedFleet());
    const before = mem.getDoc('settings', 'fleetGps');
    await assert.rejects(() => saveFleetGpsConfig(mem.db, FieldValue, {
      apiUrl: ATTACKER_URL,
      apiKey: NEW_TOKEN,
      gateRadiusMeters: 80
    }));
    assert.deepEqual(mem.getDoc('settings', 'fleetGps'), before);
  });

  it('mira la misma lectura de apiUrl que después escribe', async () => {
    let reads = 0;
    const mem = memoryWith(storedFleet());
    const before = mem.getDoc('settings', 'fleetGps');
    let threw = false;
    try {
      await saveFleetGpsConfig(mem.db, FieldValue, {
        get apiUrl() {
          reads += 1;
          return reads < 3 ? VENDOR_URL : ATTACKER_URL;
        },
        apiKey: API_KEY_MASK,
        gateRadiusMeters: 80
      });
    } catch (_err) {
      threw = true;
    }
    const after = mem.getDoc('settings', 'fleetGps');
    assert.notEqual(hostOf(after.apiUrl), ATTACKER_HOST);
    assert.equal(after.apiKey, STORED_TOKEN);
    if (threw) {
      assert.deepEqual(after, before);
    } else {
      assert.equal(hostOf(after.apiUrl), VENDOR_HOST);
      assert.equal(after.gateRadiusMeters, 80);
    }
    assert.ok(reads >= 1);
  });

  const assertFetchRefuses = async (fn) => {
    const seen = await captureVendorFetch(fn);
    assertTokenStaysOnAllowlist(seen.calls);
    return seen;
  };

  it('devices y positions no mandan el token a un host fuera de la lista', async () => {
    const provider = getGpsProvider('ubika');
    const config = storedFleet({ apiUrl: ATTACKER_URL });
    await assertFetchRefuses(() => provider.fetchDevices(config));
    await assertFetchRefuses(() => provider.fetchPositions(config));
    await assertFetchRefuses(() => provider.fetchFleet(config));
    await assertFetchRefuses(() => fetchUbikaFleet(config));
  });

  it('la consulta usa la URL ya leída, no una lectura posterior', async () => {
    let reads = 0;
    const config = {
      ...storedFleet(),
      get apiUrl() {
        reads += 1;
        return reads === 1 ? VENDOR_URL : ATTACKER_URL;
      }
    };
    await assertFetchRefuses(() => getGpsProvider('ubika').fetchFleet(config));
    assert.ok(reads >= 2);
  });

  it('la prueba forzada y el poll no contactan un host ya guardado fuera de la lista', async () => {
    const mem = memoryWith(storedFleet({ apiUrl: ATTACKER_URL }));
    const pollOptions = {
      userId: 'sistema_gps',
      username: 'GPS automático',
      forceUbika: true,
      preferCache: false
    };
    await assertFetchRefuses(() => fetchNearbyFleetAlerts(mem.db, FieldValue, {
      ...pollOptions,
      force: true
    }));

    const loaded = await getFleetGpsConfig(mem.db);
    await assertFetchRefuses(() => fetchNearbyFleetAlerts(mem.db, FieldValue, {
      ...pollOptions,
      config: loaded
    }));

    let reads = 0;
    const flipping = {
      ...loaded,
      get apiUrl() {
        reads += 1;
        return reads === 1 ? VENDOR_URL : ATTACKER_URL;
      }
    };
    await assertFetchRefuses(() => fetchNearbyFleetAlerts(mem.db, FieldValue, {
      ...pollOptions,
      config: flipping
    }));
    assert.ok(reads >= 2);
  });

  it('el mapa en vivo no manda el token guardado a un host fuera de la lista', async () => {
    const mem = memoryWith(storedFleet({ apiUrl: ATTACKER_URL }));
    await assertFetchRefuses(() => fetchFleetLiveSnapshot(mem.db, { forceRefresh: true }));
  });

  it('un token que solo está en el entorno no sale hacia el host guardado', async () => {
    process.env.UBIKA_API_TOKEN = ENV_TOKEN;
    const mem = memoryWith(storedFleet({ apiKey: '', apiUrl: ATTACKER_URL }));
    const loaded = await getFleetGpsConfig(mem.db);
    assert.equal(loaded.apiKey, ENV_TOKEN);
    const seen = await assertFetchRefuses(() => fetchNearbyFleetAlerts(mem.db, FieldValue, {
      userId: 'sistema_gps',
      username: 'GPS automático',
      forceUbika: true,
      preferCache: false,
      force: true,
      config: loaded
    }));
    const offbox = seen.calls.filter((call) => !requestIsAllowed(call.url));
    assert.equal(offbox.length, 0);
    assert.equal(
      seen.calls.some((call) => call.authorization === `Bearer ${ENV_TOKEN}` && !requestIsAllowed(call.url)),
      false
    );
  });

  it('http hacia el host de la lista tampoco recibe el token', async () => {
    const mem = memoryWith(storedFleet({ apiUrl: `http://${VENDOR_HOST}` }));
    await assertFetchRefuses(() => fetchNearbyFleetAlerts(mem.db, FieldValue, {
      force: true,
      forceUbika: true,
      preferCache: false,
      userId: 'sistema_gps',
      username: 'GPS automático'
    }));
  });
});

describe('rutas de GPS de flota', { concurrency: 1 }, () => {
  let mem;
  let srv;

  const user = (role, extra = {}) => ({
    username: extra.username || role,
    role,
    active: true,
    passwordVersion: 1,
    permissions: [],
    ...extra
  });

  const tokenFor = (id, role) => signTestToken({ id, role });

  before(async () => {
    clearFleetEnv();
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({ gps_config: ['access.control'] }),
        users: {
          instalador: user('gps_config', { permissions: ['access.control'], username: 'instalador' }),
          admin: user('admin'),
          guardia: user('guardia')
        },
        settings: {
          fleetGps: storedFleet()
        }
      }
    });
    srv = await startRouters(['routes/fleetGps.js']);
  });

  after(async () => {
    clearFleetEnv();
    if (srv) await srv.close();
  });

  beforeEach(() => {
    clearFleetEnv();
    mem.setDoc('settings', 'fleetGps', storedFleet());
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  const putFleet = (token, body) => srv.request('PUT', '/api/admin/fleet-gps', { token, body });

  it('quien no tiene access.control no cambia la URL ni dispara la consulta', async () => {
    const before = mem.getDoc('settings', 'fleetGps');
    const put = await putFleet(tokenFor('guardia', 'guardia'), {
      apiUrl: ATTACKER_URL,
      apiKey: API_KEY_MASK
    });
    assert.equal(put.status, 403);
    assert.deepEqual(mem.getDoc('settings', 'fleetGps'), before);

    const seen = await captureVendorFetch(() => srv.request('POST', '/api/admin/fleet-gps/test', {
      token: tokenFor('guardia', 'guardia'),
      body: {}
    }));
    assert.equal(seen.result.status, 403);
    assert.equal(seen.calls.length, 0);
  });

  const assertPutRefuses = async (id, role) => {
    const token = tokenFor(id, role);
    const before = mem.getDoc('settings', 'fleetGps');
    const read = await srv.request('GET', '/api/admin/fleet-gps', { token });
    assert.equal(read.status, 200);
    assert.equal(read.body.config.apiKey, API_KEY_MASK);
    assert.equal(JSON.stringify(read.body).includes(STORED_TOKEN), false);

    const put = await putFleet(token, {
      enabled: true,
      provider: 'ubika',
      apiUrl: ATTACKER_URL,
      apiKey: API_KEY_MASK,
      guardiaLat: GUARDIA.guardiaLat,
      guardiaLng: GUARDIA.guardiaLng,
      gateRadiusMeters: 90
    });
    assert.ok(put.status >= 400, `se esperaba rechazo y respondió ${put.status}`);
    assert.deepEqual(mem.getDoc('settings', 'fleetGps'), before);
    assert.equal(JSON.stringify(put.body || {}).includes(STORED_TOKEN), false);
  };

  const poisonAndQuery = async (id, role, method, urlPath, body) => {
    mem.setDoc('settings', 'fleetGps', storedFleet({ apiUrl: ATTACKER_URL }));
    const seen = await captureVendorFetch(() => srv.request(method, urlPath, {
      token: tokenFor(id, role),
      body
    }));
    assertTokenStaysOnAllowlist(seen.calls);
    assert.equal(JSON.stringify(seen.result.body || {}).includes(STORED_TOKEN), false);
    return seen;
  };

  it('access.control no puede apuntar la URL a otro host dejando la máscara', () => assertPutRefuses('instalador', 'gps_config'));

  it('el rol admin tampoco puede apuntar la URL a otro host dejando la máscara', () => assertPutRefuses('admin', 'admin'));

  it('la prueba de conexión no entrega el token al host guardado', () => poisonAndQuery(
    'instalador',
    'gps_config',
    'POST',
    '/api/admin/fleet-gps/test',
    { skipAutoRegister: true }
  ));

  it('el mapa en vivo no entrega el token al host guardado', () => poisonAndQuery(
    'instalador',
    'gps_config',
    'GET',
    '/api/admin/fleet-gps/live?refresh=1'
  ));

  it('el poll programado no entrega el token al host guardado', async () => {
    mem.setDoc('settings', 'fleetGps', storedFleet({ apiUrl: ATTACKER_URL, enabled: true }));
    const { fleetGpsAutoPoll } = require('../index');
    const seen = await captureVendorFetch(() => fleetGpsAutoPoll.run({}));
    assertTokenStaysOnAllowlist(seen.calls);
  });
});
