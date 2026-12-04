/**
 * El listado de puertas no debe entregar el secreto de la estación a quien
 * solo puede abrir por la nube. Con ese secreto, el servidor de la estación
 * pulsa el relé de la otra puerta del estanco aunque la nube lo rechace,
 * aunque la cuenta ya esté desactivada y sin dejar el pulso en accessEvents.
 *
 * Estos tests fallan mientras ese camino siga abierto.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const path = require('path');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const bridgePath = path.join(__dirname, '..', '..', 'scripts', 'programa-estacion.js');
const {
  normalizeReaderConfig,
  createLocalStationServer,
  buildStationLocalHandlers,
  startReaderRuntime,
  DEFAULTS
} = require(bridgePath);

/** Valor de prueba, no es un secreto real. */
const STATION_BEARER = 'PLACEHOLDER_STATION_BEARER';

const user = (role) => ({
  username: role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: []
});

const tokenFor = (id, role) => signTestToken({ id, role });

const reservePort = () => new Promise((resolve) => {
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const reserved = probe.address().port;
    probe.close(() => resolve(reserved));
  });
});

const listenRelay = () => new Promise((resolve) => {
  const hits = [];
  const server = net.createServer((socket) => {
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', () => {});
    hits.push({ chunks });
    socket.write('1');
  });
  server.listen(0, '127.0.0.1', () => {
    resolve({
      server,
      port: server.address().port,
      hits,
      close: () => new Promise((done) => server.close(() => done()))
    });
  });
});

const stationRequest = (port, method, urlPath, { headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        Accept: 'application/json',
        ...(payload ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        } : {}),
        ...headers
      }
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch (_err) { data = { raw }; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

const bearerFromBody = (text) => (
  String(text || '').includes(STATION_BEARER) ? STATION_BEARER : ''
);

describe('secreto de estación en el listado de puertas', () => {
  let mem;
  let srv;
  let relay;
  let station;
  let runtimes = [];

  after(async () => {
    if (srv) await srv.close();
    if (station) await station.close();
    for (const rt of runtimes) {
      try { rt.stop(); } catch (_err) { /* ignore */ }
    }
    if (relay) await relay.close();
  });

  it('un guardia sin permiso de forzar no saca el secreto ni pulsa la otra puerta del estanco', async () => {
    assert.equal(DEFAULTS.localServerHost, '0.0.0.0');

    relay = await listenRelay();
    const stationPort = await reservePort();
    const localRelay = {
      driver: 'sr201',
      host: '127.0.0.1',
      port: relay.port,
      channel: 1,
      pulseMode: 'timed',
      pulseSeconds: 1
    };
    const readerCfg = (doorId, readerId) => ({
      ...normalizeReaderConfig({
        doorId,
        readerId,
        inputMode: 'stdin',
        offlineCache: false
      }, { apiBaseUrl: 'http://127.0.0.1', reconnectMinMs: 50, reconnectMaxMs: 50 }),
      localRelay
    });

    const noCloud = async () => {
      throw Object.assign(new Error('sin nube'), { status: 0 });
    };
    runtimes = [
      await startReaderRuntime(readerCfg('exterior', 'R-ext'), { skipHardware: true, requestJson: noCloud }),
      await startReaderRuntime(readerCfg('interior', 'R-int'), { skipHardware: true, requestJson: noCloud })
    ];
    const handlers = buildStationLocalHandlers(runtimes);
    station = await createLocalStationServer({
      host: '0.0.0.0',
      port: stationPort,
      secret: STATION_BEARER,
      getStatus: handlers.getStatus,
      openDoor: handlers.openDoor
    });

    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          portero: ['access.manual_open'],
          puertas: ['access.doors.manage']
        }),
        users: {
          portero: user('portero'),
          puertas: user('puertas')
        },
        settings: {
          doorsConfig: {
            version: 1,
            defaultDoorId: 'exterior',
            doors: [
              {
                id: 'exterior',
                name: 'Exterior',
                active: true,
                relayMode: 'local',
                airlockGroupId: 'estanco-1',
                airlockRole: 'outer',
                device: { driver: 'sr201', host: '127.0.0.1', port: 6722, channel: 1 }
              },
              {
                id: 'interior',
                name: 'Interior',
                active: true,
                relayMode: 'local',
                airlockGroupId: 'estanco-1',
                airlockRole: 'inner',
                device: { driver: 'sr201', host: '127.0.0.1', port: 6722, channel: 2 }
              }
            ],
            airlockGroups: [{
              id: 'estanco-1',
              name: 'Estanco',
              enabled: true,
              doorIds: ['exterior', 'interior'],
              outerDoorId: 'exterior',
              outerCloseDelayMs: 600000,
              interDoorDelayMs: 2000,
              transitTimeoutMs: 120000
            }]
          }
        },
        lectores: {
          'l-ext': { doorId: 'exterior', estacionId: 'est-1', readerId: 'R-ext' },
          'l-int': { doorId: 'interior', estacionId: 'est-1', readerId: 'R-int' }
        },
        estaciones: {
          'est-1': {
            nombre: 'Mini planta',
            activa: true,
            direccionRedLocal: '127.0.0.1',
            puertoServidorLocal: station.port,
            secretoLocal: STATION_BEARER
          }
        },
        doorAirlockStates: {
          'estanco-1': {
            groupId: 'estanco-1',
            phase: 'outer_open',
            outerOpenedAtMs: Date.now()
          }
        }
      }
    });
    srv = await startRouters(['routes/access.js']);

    const guard = await srv.request('GET', '/api/guard/doors', {
      token: tokenFor('portero', 'portero')
    });
    assert.equal(guard.status, 200, guard.text);
    const leaked = bearerFromBody(guard.text);
    const listed = (guard.body?.doors || []).find((door) => door.id === 'interior');
    const announcedHost = listed?.localStation?.direccionRedLocal || '';
    const announcedPort = Number(listed?.localStation?.puertoServidorLocal) || 0;

    const cloud = await srv.request('POST', '/api/guard/open-door', {
      token: tokenFor('portero', 'portero'),
      body: { doorId: 'interior', reason: 'apertura_manual_guardia' }
    });
    assert.equal(cloud.status, 409, cloud.text);
    assert.equal(cloud.body?.code, 'AIRLOCK_OTHER_OPEN');

    mem.setDoc('users', 'portero', { ...user('portero'), active: false });
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
    const disabled = await srv.request('GET', '/api/guard/doors', {
      token: tokenFor('portero', 'portero')
    });
    assert.equal(disabled.status, 401, disabled.text);

    let relayHits = relay.hits.length;
    let stationStatus = 0;
    if (leaked && announcedHost && announcedPort) {
      const opened = await stationRequest(announcedPort, 'POST', '/open/interior', {
        headers: { Authorization: `Bearer ${leaked}` }
      });
      stationStatus = opened.status;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      relayHits = relay.hits.length;
    }

    const { db } = require('../firestore');
    const events = await db.collection('accessEvents').get();
    const recordedPulse = events.docs.filter((doc) => {
      const data = doc.data() || {};
      return data.doorId === 'interior' && data.relayTriggered === true;
    });

    const problems = [];
    if (leaked) problems.push('listado');
    if (relayHits !== 0) problems.push('pulso');
    if (stationStatus === 200) problems.push('estacion-200');
    if (recordedPulse.length !== 0) problems.push('auditoria');
    assert.deepEqual(problems, []);
  });

  it('quien administra puertas y no las estaciones tampoco recibe el secreto', async () => {
    const res = await srv.request('GET', '/api/admin/doors-config', {
      token: tokenFor('puertas', 'puertas')
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(bearerFromBody(res.text) === '', true);
  });
});
