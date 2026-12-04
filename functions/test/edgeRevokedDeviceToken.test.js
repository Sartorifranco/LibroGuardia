const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const BUNDLE_MARKER = 'marcador-bundle-prueba';
const LIVE_MARKER = 'marcador-vivo-prueba';

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

const newKeyPair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
  return { publicKey, privateKey, raw };
};

const signTokenRequest = (privateKey, deviceId, ts) => (
  crypto.sign(null, Buffer.from(`mss-edge-token\n${deviceId}\n${ts}`), privateKey).toString('base64')
);

const grantedEvent = (id, ts) => ({
  id,
  seq: 1,
  hubSeq: 1,
  ts,
  clockQ: 'ntp',
  deviceId: 'ctl-local',
  doorId: 'p1',
  side: 'in',
  type: 'access',
  credType: 'dni',
  credHash: 'hash-prueba',
  cardholderId: 'per-prueba',
  decision: 'grant',
  reason: 'directo',
  payload: { name: 'Persona de prueba', idNumberMasked: '***000', relayConfirmed: true, doorOpened: true }
});

describe('Edge: un token de equipo ya emitido no sirve si el equipo dejó de estar activo', () => {
  let mem;
  let srv;
  let edgeIngest;
  let compilerCalls;
  const notifications = [];
  const adminToken = signTestToken({ id: 'admin', role: 'admin', username: 'admin' });
  const guardiaToken = signTestToken({ id: 'guardia', role: 'guardia', username: 'guardia' });
  let ipSeq = 0;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          admin: user('admin'),
          guardia: user('guardia')
        },
        settings: {
          doorsConfig: {
            doors: [
              { id: 'p1', name: 'Estanco exterior', controllerId: 'ctl-local', siteId: 'principal' }
            ]
          },
          accessControl: {}
        }
      },
      stubs: {
        'lib/notifications/index.js': {
          notifySafe: (type, payload) => notifications.push({ type, payload }),
          onAdminAuditLogged: async () => {}
        }
      }
    });
    edgeIngest = require('../lib/edgeIngest');
    compilerCalls = [];
    edgeIngest.setSiteCompilerForTests({
      getHead: async (siteId) => {
        compilerCalls.push({ op: 'head', siteId });
        return { version: 9, marker: BUNDLE_MARKER, siteId };
      },
      getChunks: async (siteId, names) => {
        compilerCalls.push({ op: 'chunks', siteId, names: [...names] });
        return { people: { marker: BUNDLE_MARKER, names } };
      },
      getSigningPublicKey: async () => ({ keyId: 'k-prueba', publicKey: 'pem-prueba' })
    });
    srv = await startRouters(['routes/edge.js']);
  });

  after(async () => {
    edgeIngest.setSiteCompilerForTests(undefined);
    await srv.close();
  });

  const nextIp = () => {
    ipSeq += 1;
    return `10.8.0.${ipSeq}`;
  };

  const createDevice = async (body) => {
    const res = await srv.request('POST', '/api/admin/devices', { token: adminToken, body });
    assert.equal(res.status, 201, res.body?.code || res.body?.message);
    return res.body;
  };

  const enrollAndToken = async ({ kind, name }) => {
    const created = await createDevice({ siteId: 'principal', kind, name });
    const keys = newKeyPair();
    const enrolled = await srv.request('POST', '/api/edge/v1/enroll', {
      body: { code: created.enrollment.code, publicKey: keys.raw, kind, hostname: 'pc-banco' },
      headers: { 'x-forwarded-for': nextIp() }
    });
    assert.equal(enrolled.status, 201, enrolled.body?.code || enrolled.body?.message);
    const ts = Date.now();
    const issued = await srv.request('POST', '/api/edge/v1/token', {
      body: {
        deviceId: enrolled.body.deviceId,
        ts,
        signature: signTokenRequest(keys.privateKey, enrolled.body.deviceId, ts),
        refreshToken: enrolled.body.refreshToken
      }
    });
    assert.equal(issued.status, 200, issued.body?.code || issued.body?.message);
    assert.equal(typeof issued.body.token, 'string');
    return { deviceId: enrolled.body.deviceId, token: issued.body.token, kind };
  };

  const revoke = async (deviceId) => {
    const res = await srv.request('POST', `/api/admin/devices/${deviceId}/revoke`, {
      token: adminToken,
      body: { reason: 'equipo retirado del predio' }
    });
    assert.equal(res.status, 200, res.body?.code || res.body?.message);
    assert.equal(mem.getDoc('devices', deviceId).status, 'revoked');
    assert.equal(mem.getDoc('devices', deviceId).refreshHash, null);
    return res;
  };

  const replace = async (deviceId) => {
    const res = await srv.request('POST', `/api/admin/devices/${deviceId}/replace`, {
      token: adminToken,
      body: {}
    });
    assert.equal(res.status, 201, res.body?.code || res.body?.message);
    assert.equal(mem.getDoc('devices', deviceId).status, 'replaced');
    assert.equal(mem.getDoc('devices', deviceId).refreshHash, null);
    return res;
  };

  const rejectionOf = (res) => ({
    status: res.status,
    code: res.body?.code || null,
    leakedBundle: JSON.stringify(res.body || {}).includes(BUNDLE_MARKER),
    leakedLive: JSON.stringify(res.body || {}).includes(LIVE_MARKER)
  });

  const assertRejected = (res, observed = {}, expected = {}) => {
    assert.deepEqual(
      { ...rejectionOf(res), ...observed },
      { status: 401, code: 'DEVICE_REVOKED', leakedBundle: false, leakedLive: false, ...expected }
    );
  };

  const warmHead = async (token) => {
    const res = await srv.request('GET', '/api/edge/v1/head', { token });
    assert.equal(res.status, 200, res.body?.code || res.body?.message);
    assert.equal(res.body?.head?.marker, BUNDLE_MARKER);
    compilerCalls.length = 0;
    return res;
  };

  it('el hub activo sigue pudiendo leer el head después de que se revocó otro equipo', async () => {
    const vivo = await enrollAndToken({ kind: 'hub', name: 'Hub que sigue' });
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub que se va' });
    await revoke(baja.deviceId);
    const res = await srv.request('GET', '/api/edge/v1/head', { token: vivo.token });
    assert.equal(res.status, 200, res.body?.code || res.body?.message);
    assert.equal(res.body.head.marker, BUNDLE_MARKER);
    assert.equal(compilerCalls.at(-1)?.siteId, 'principal');
  });

  it('head: el token del hub revocado no descarga el bundle, ni aunque otro hub del sitio siga activo', async () => {
    const vivo = await enrollAndToken({ kind: 'hub', name: 'Hub vigente head' });
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado head' });
    await warmHead(baja.token);
    await revoke(baja.deviceId);
    compilerCalls.length = 0;
    const res = await srv.request('GET', '/api/edge/v1/head?siteId=otro-sitio', { token: baja.token });
    assertRejected(res, { compilerCalls: compilerCalls.length }, { compilerCalls: 0 });
    const still = await srv.request('GET', '/api/edge/v1/head', { token: vivo.token });
    assert.equal(still.status, 200);
  });

  it('head: el token del controlador revocado no descarga el bundle', async () => {
    const revokedCtl = await enrollAndToken({ kind: 'controller', name: 'Controlador revocado' });
    await warmHead(revokedCtl.token);
    await revoke(revokedCtl.deviceId);
    compilerCalls.length = 0;
    const revokedRes = await srv.request('GET', '/api/edge/v1/head', { token: revokedCtl.token });
    assertRejected(revokedRes, { compilerCalls: compilerCalls.length }, { compilerCalls: 0 });
  });

  it('head: el token del controlador reemplazado no descarga el bundle', async () => {
    const replacedCtl = await enrollAndToken({ kind: 'controller', name: 'Controlador reemplazado' });
    await warmHead(replacedCtl.token);
    await replace(replacedCtl.deviceId);
    compilerCalls.length = 0;
    const replacedRes = await srv.request('GET', '/api/edge/v1/head', { token: replacedCtl.token });
    assertRejected(replacedRes, { compilerCalls: compilerCalls.length }, { compilerCalls: 0 });
  });

  it('chunks: el token del hub revocado no lee el bundle, aunque el pedido nombre a un hub activo', async () => {
    const vivo = await enrollAndToken({ kind: 'hub', name: 'Hub vigente chunks' });
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado chunks' });
    const before = await srv.request('GET', '/api/edge/v1/chunks?names=people', { token: baja.token });
    assert.equal(before.status, 200, before.body?.code || before.body?.message);
    assert.equal(before.body.chunks.people.marker, BUNDLE_MARKER);
    await revoke(baja.deviceId);
    compilerCalls.length = 0;
    const res = await srv.request(
      'GET',
      `/api/edge/v1/chunks?names=people,doors&deviceId=${encodeURIComponent(vivo.deviceId)}&siteId=otro-sitio`,
      { token: baja.token }
    );
    assertRejected(
      res,
      { compilerCalls: compilerCalls.filter((call) => call.op === 'chunks').length },
      { compilerCalls: 0 }
    );
  });

  it('eventos: el token del hub revocado no deja un ingreso autorizado ni una alarma', async () => {
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado eventos' });
    await warmHead(baja.token);
    const ts = Date.UTC(2026, 9, 8, 15, 0, 0);
    const first = await srv.request('POST', '/api/edge/v1/events', {
      token: baja.token,
      body: {
        hubId: baja.deviceId,
        events: [grantedEvent('paso-vigente', ts)],
        hubSeqFrom: 1,
        hubSeqTo: 1
      }
    });
    assert.equal(first.status, 200, first.body?.code || first.body?.message);
    const entryId = `edge_${baja.deviceId}_paso-vigente`;
    assert.equal(mem.getDoc('entries', entryId).accessAuthorized, true);
    await revoke(baja.deviceId);
    notifications.length = 0;
    const laterTs = ts + 60_000;
    const res = await srv.request('POST', '/api/edge/v1/events', {
      token: baja.token,
      body: {
        hubId: baja.deviceId,
        events: [
          grantedEvent('paso-revocado', laterTs),
          {
            id: 'alarma-revocada',
            ts: laterTs + 1,
            type: 'alarm',
            reason: 'duress',
            decision: null,
            doorId: 'p1',
            deviceId: 'ctl-local',
            payload: { state: 'raised', alarmId: `alarma-${baja.deviceId}`, name: 'Persona de prueba' }
          }
        ],
        hubSeqFrom: 2,
        hubSeqTo: 3
      }
    });
    const forgedId = `edge_${baja.deviceId}_paso-revocado`;
    assertRejected(res, {
      forgedEntry: mem.hasDoc('entries', forgedId),
      forgedAuthorized: mem.getDoc('entries', forgedId)?.accessAuthorized ?? null
    }, {
      forgedEntry: false,
      forgedAuthorized: null
    });
    assert.equal(mem.hasDoc('entries', forgedId), false);
    const journalId = edgeIngest.journalDocId({ hubId: baja.deviceId, hubSeqFrom: 2, firstTs: laterTs });
    assert.equal(mem.hasDoc('sites/principal/journal', journalId), false);
    assert.equal(mem.hasDoc('sites/principal/alarms', `alarma-${baja.deviceId}`), false);
    assert.equal(notifications.length, 0);
    assert.equal(mem.getDoc('entries', entryId).accessAuthorized, true);
  });

  it('eventos: el token revocado no escribe el lote a nombre del hub que el body dice que sigue activo', async () => {
    const vivo = await enrollAndToken({ kind: 'hub', name: 'Hub activo en el body' });
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado con body ajeno' });
    await warmHead(baja.token);
    await revoke(baja.deviceId);
    const ts = Date.UTC(2026, 9, 8, 16, 0, 0);
    const res = await srv.request('POST', '/api/edge/v1/events', {
      token: baja.token,
      body: {
        hubId: vivo.deviceId,
        siteId: 'principal',
        events: [grantedEvent('paso-ajeno', ts)],
        hubSeqFrom: 7,
        hubSeqTo: 7
      }
    });
    assertRejected(res, {
      entryOnActiveHub: mem.hasDoc('entries', `edge_${vivo.deviceId}_paso-ajeno`),
      entryOnRevokedHub: mem.hasDoc('entries', `edge_${baja.deviceId}_paso-ajeno`)
    }, {
      entryOnActiveHub: false,
      entryOnRevokedHub: false
    });
    assert.equal(mem.hasDoc('entries', `edge_${vivo.deviceId}_paso-ajeno`), false);
    assert.equal(mem.hasDoc('entries', `edge_${baja.deviceId}_paso-ajeno`), false);
    const journalId = edgeIngest.journalDocId({ hubId: vivo.deviceId, hubSeqFrom: 7, firstTs: ts });
    assert.equal(mem.hasDoc('sites/principal/journal', journalId), false);
  });

  const openCommand = async () => {
    const created = await srv.request('POST', '/api/guard/doors/p1/remote-open', {
      token: guardiaToken,
      body: { reason: 'prueba de revocación' }
    });
    assert.equal(created.status, 202, created.body?.code || created.body?.message);
    return created.body.command.id;
  };

  it('comandos: el token del hub revocado no lista las aperturas pendientes', async () => {
    const vivo = await enrollAndToken({ kind: 'hub', name: 'Hub vigente listado' });
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado listado' });
    await warmHead(baja.token);
    const listedId = await openCommand();
    await revoke(baja.deviceId);
    const listedBefore = mem.getDoc('sites/principal/commands', listedId);

    const listed = await srv.request(
      'GET',
      `/api/edge/v1/commands?status=pending&deviceId=${encodeURIComponent(vivo.deviceId)}`,
      { token: baja.token }
    );
    assertRejected(listed, {
      listedDoor: listed.body?.commands?.some((cmd) => cmd.id === listedId) ?? false,
      storedStatus: mem.getDoc('sites/principal/commands', listedId)?.status ?? null
    }, {
      listedDoor: false,
      storedStatus: 'pending'
    });
    assert.deepEqual(mem.getDoc('sites/principal/commands', listedId), listedBefore);
  });

  it('comandos: el token del hub revocado no marca la apertura como hecha, aunque el body nombre un hub activo', async () => {
    const vivo = await enrollAndToken({ kind: 'hub', name: 'Hub vigente resultado' });
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado resultado' });
    await warmHead(baja.token);
    const completedId = await openCommand();
    await revoke(baja.deviceId);
    const completedBefore = mem.getDoc('sites/principal/commands', completedId);

    const done = await srv.request('POST', `/api/edge/v1/commands/${completedId}/result`, {
      token: baja.token,
      body: {
        status: 'done',
        hubId: vivo.deviceId,
        deviceId: vivo.deviceId,
        relayConfirmed: true,
        doorOpened: true
      }
    });
    assertRejected(done, {
      storedStatus: mem.getDoc('sites/principal/commands', completedId)?.status ?? null,
      completedBy: mem.getDoc('sites/principal/commands', completedId)?.completedBy ?? null
    }, {
      storedStatus: 'pending',
      completedBy: null
    });
    assert.deepEqual(mem.getDoc('sites/principal/commands', completedId), completedBefore);
    assert.equal(mem.getDoc('sites/principal/commands', completedId).status, 'pending');

    const byVivo = await srv.request('POST', `/api/edge/v1/commands/${completedId}/result`, {
      token: vivo.token,
      body: { status: 'done', relayConfirmed: true, doorOpened: true }
    });
    assert.equal(byVivo.status, 200, byVivo.body?.code || byVivo.body?.message);
    assert.equal(byVivo.body.command.status, 'done');
    assert.equal(mem.getDoc('sites/principal/commands', completedId).completedBy, vivo.deviceId);
  });

  it('live: el token del hub revocado no publica el resumen que ve el guardia', async () => {
    const baja = await enrollAndToken({ kind: 'hub', name: 'Hub revocado live' });
    await warmHead(baja.token);
    const before = await srv.request('POST', '/api/edge/v1/live', {
      token: baja.token,
      body: { summary: { inside: 1 } }
    });
    assert.equal(before.status, 200, before.body?.code || before.body?.message);
    await revoke(baja.deviceId);
    const res = await srv.request('POST', '/api/edge/v1/live', {
      token: baja.token,
      body: { summary: { inside: 99, marker: LIVE_MARKER }, hubId: 'hub-ajeno', siteId: 'otro-sitio' }
    });
    const stored = mem.getDoc('sites/principal/live', 'summary');
    assertRejected(res, {
      storedInside: stored?.summary?.inside ?? null,
      storedMarker: JSON.stringify(stored || {}).includes(LIVE_MARKER)
    }, {
      storedInside: 1,
      storedMarker: false
    });
    assert.equal(stored.summary.inside, 1);
    assert.equal(JSON.stringify(stored).includes(LIVE_MARKER), false);
    const view = await srv.request('GET', '/api/sites/principal/live', { token: guardiaToken });
    assert.equal(view.status, 200, view.body?.code || view.body?.message);
    assert.equal(view.body.summary.inside, 1);
    assert.equal(JSON.stringify(view.body).includes(LIVE_MARKER), false);
  });
});
