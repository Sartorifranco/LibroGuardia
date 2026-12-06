/**
 * La creación de un ingreso no debe devolver la configuración de acceso.
 * El puente SR201 autentica /pulse con bridgeSecret (Bearer + HMAC).
 * Estos tests fallan mientras la respuesta incluya ese objeto.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');
const { DEFAULT_ROLE_PERMISSIONS } = require('../permissions');
const { signRelayRequest, createNonceStore } = require('../lib/relayHmac');
const bridge = require('../../scripts/programa-apertura-internet');

// Valor ficticio de prueba. No es una clave de un predio.
const PLACEHOLDER_BRIDGE_SECRET = 'placeholder-bridge-secret';
const PLACEHOLDER_BRIDGE_URL = 'https://placeholder.example/tunnel';
const PLACEHOLDER_HOST = '203.0.113.50';
const PLACEHOLDER_PORT = 6722;

const user = (role) => ({
  username: role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: []
});

const tokenFor = (id, role) => signTestToken({ id, role });

const personalEntry = (extra = {}) => ({
  type: 'personal',
  movementType: 'ingreso',
  name: 'Juan Perez',
  idNumber: '30111222',
  entrySource: 'manual',
  ...extra
});

const secretKeysIn = (value, found = []) => {
  if (!value || typeof value !== 'object') return found;
  Object.entries(value).forEach(([key, child]) => {
    if (key === 'bridgeSecret' || key === 'bridgeUrl' || key === 'httpAuthToken') found.push(key);
    secretKeysIn(child, found);
  });
  return found;
};

const assertNoAccessSecrets = (body, label) => {
  const text = JSON.stringify(body);
  assert.equal(text.includes(PLACEHOLDER_BRIDGE_SECRET), false, `${label}: la respuesta incluye bridgeSecret`);
  assert.equal(text.includes(PLACEHOLDER_BRIDGE_URL), false, `${label}: la respuesta incluye bridgeUrl`);
  assert.equal(text.includes(PLACEHOLDER_HOST), false, `${label}: la respuesta incluye el host del controlador`);
  assert.deepEqual(secretKeysIn(body), [], `${label}: quedaron claves de secreto`);
  if (body && Object.prototype.hasOwnProperty.call(body, 'access')) {
    assert.equal(body.access?.config, undefined, `${label}: access.config no debe viajar`);
  }
};

const assertDecision = (body, label) => {
  const access = body?.access || {};
  const entry = body?.entry || {};
  const authorized = access.authorized ?? entry.accessAuthorized ?? body?.accessAuthorized;
  const reason = access.reason ?? entry.accessReason ?? body?.accessReason;
  const relayTriggered = access.relay?.triggered ?? entry.relayTriggered ?? body?.relayTriggered;
  assert.equal(typeof authorized, 'boolean', `${label}: falta authorized`);
  assert.equal(typeof reason, 'string', `${label}: falta reason`);
  assert.equal(typeof relayTriggered, 'boolean', `${label}: falta si el relevador disparó`);
  assertNoAccessSecrets(body, label);
};

const pulseWithSecret = async (presentedSecret, { host, port, bridgeSecret = presentedSecret }) => {
  const rawBody = JSON.stringify({ channel: 1, mode: 'jog', seconds: 1, host, port });
  const signed = signRelayRequest({ secret: presentedSecret, method: 'POST', path: '/pulse', body: rawBody });
  const tcp = [];
  const settings = bridge.resolveBridgeSettings({
    fileCfg: {
      sr201Host: host,
      sr201Port: port,
      bridgeSecret
    },
    env: {}
  });
  const deps = {
    sendTcpCommand: async (...args) => {
      tcp.push(args);
      return { confirmed: true, response: 'ok' };
    },
    sendTimedPulseTcp: async () => ({ confirmed: true }),
    queryRelayStatusTcp: async () => ({})
  };
  const out = await bridge.handlePulse({
    settings,
    headers: {
      authorization: `Bearer ${presentedSecret}`,
      'x-mss-timestamp': signed.timestamp,
      'x-mss-nonce': signed.nonce,
      'x-mss-signature': signed.signature
    },
    rawBody,
    nonces: createNonceStore(),
    deps
  });
  return { out, tcp };
};

describe('La entrada no revela la clave del puente de relé', () => {
  let mem;
  let srv;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          mon: user('monitoreo'),
          guard: user('guardia'),
          sup: user('supervisor'),
          emp: user('empleado-visitas'),
          admin: user('admin')
        },
        settings: {
          accessControl: {
            enabled: false,
            host: PLACEHOLDER_HOST,
            port: PLACEHOLDER_PORT,
            bridgeUrl: PLACEHOLDER_BRIDGE_URL,
            bridgeSecret: PLACEHOLDER_BRIDGE_SECRET,
            relayChannel: 1,
            pulseMode: 'jog',
            pulseSeconds: 1,
            triggerOn: 'ingreso',
            allowManualOverride: false,
            denyMessage: 'Acceso denegado: no tiene autorización vigente'
          }
        }
      }
    });
    srv = await startRouters(['routes/entries.js', 'routes/access.js']);
  });

  after(async () => { await srv.close(); });

  it('monitoreo crea un ingreso y no recibe la clave con la que el puente abre la puerta', async () => {
    const monitoreoPerms = DEFAULT_ROLE_PERMISSIONS.monitoreo;
    assert.ok(monitoreoPerms.includes('entries.create'));
    assert.equal(monitoreoPerms.includes('access.manual_open'), false);
    assert.equal(monitoreoPerms.includes('access.control'), false);

    const openDoor = await srv.request('POST', '/api/guard/open-door', {
      token: tokenFor('mon', 'monitoreo'),
      body: { doorId: 'puerta-1' }
    });
    assert.equal(openDoor.status, 403, openDoor.text);

    const adminRead = await srv.request('GET', '/api/admin/access-control', {
      token: tokenFor('mon', 'monitoreo')
    });
    assert.equal(adminRead.status, 403, adminRead.text);

    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('mon', 'monitoreo'),
      body: personalEntry()
    });
    assert.equal(res.status, 201, res.text);

    const leaked = res.body?.access?.config?.bridgeSecret;
    if (typeof leaked === 'string' && leaked.length > 0) {
      const target = {
        host: res.body.access.config.host,
        port: Number(res.body.access.config.port),
        bridgeSecret: leaked
      };
      const denied = await pulseWithSecret('otra-clave-que-no-sirve-xxxx', target);
      assert.equal(denied.out.status, 401);
      assert.equal(denied.tcp.length, 0);

      const opened = await pulseWithSecret(leaked, target);
      assert.equal(opened.out.status, 200, 'el puente rechazó la clave devuelta por la entrada');
      assert.equal(opened.tcp.length, 1);
    }

    assertDecision(res.body, 'POST /api/entries ingreso');
    assert.equal(
      mem.getDoc('settings', 'accessControl').bridgeSecret,
      PLACEHOLDER_BRIDGE_SECRET
    );
  });

  it('un egreso del mismo rol tampoco devuelve la configuración', async () => {
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('mon', 'monitoreo'),
      body: personalEntry({ movementType: 'egreso', name: 'Maria Lopez', idNumber: '27888999' })
    });
    assert.equal(res.status, 201, res.text);
    assertDecision(res.body, 'POST /api/entries egreso');
  });

  it('el ingreso de emergencia por el libro devuelve solo la decisión', async () => {
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('guard', 'guardia'),
      body: personalEntry({
        name: 'Ana Ruiz',
        idNumber: '28999888',
        reasonCode: 'medico',
        reasonText: 'necesita entrar ya'
      })
    });
    assert.equal(res.status, 201, res.text);
    assertDecision(res.body, 'POST /api/entries emergencia');
  });

  it('el pedido de autorización desde la entrada devuelve solo la decisión', async () => {
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('sup', 'supervisor'),
      body: personalEntry({
        name: 'Pedro Gomez',
        idNumber: '32444555',
        allowAccessOverride: true
      })
    });
    assert.equal(res.status, 201, res.text);
    assertDecision(res.body, 'POST /api/entries solicitud');
  });

  it('POST /api/guard/exceptional-entry devuelve solo la decisión', async () => {
    const res = await srv.request('POST', '/api/guard/exceptional-entry', {
      token: tokenFor('guard', 'guardia'),
      body: {
        name: 'Luis Diaz',
        idNumber: '26777111',
        movementType: 'ingreso',
        reasonCode: 'incendio',
        reasonText: 'hay humo en el hall'
      }
    });
    assert.equal(res.status, 201, res.text);
    assertDecision(res.body, 'POST /api/guard/exceptional-entry');
  });

  it('sin entries.create no se crea la entrada', async () => {
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('emp', 'empleado-visitas'),
      body: personalEntry()
    });
    assert.equal(res.status, 403, res.text);
    assertNoAccessSecrets(res.body, 'sin permiso');
  });

  it('la lectura de administración sigue enmascarando bridgeSecret', async () => {
    const res = await srv.request('GET', '/api/admin/access-control', {
      token: tokenFor('admin', 'admin')
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.config.bridgeSecret.startsWith('••••'), true);
    assert.equal(JSON.stringify(res.body).includes(PLACEHOLDER_BRIDGE_SECRET), false);
    assert.equal(res.body.config.hasBridgeSecret, true);
    assert.equal(
      mem.getDoc('settings', 'accessControl').bridgeSecret,
      PLACEHOLDER_BRIDGE_SECRET
    );
  });
});
