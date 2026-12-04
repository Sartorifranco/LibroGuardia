/**
 * El mismo fallo en el hub LAN: el chunk de operadores copia el hash y
 * mustChangePassword, el login entrega token y requireOperator no lee la
 * bandera. Tiene que fallar mientras una cuenta en ese estado pueda listar
 * puertas o pedir una apertura. La contraseña sale de INITIAL_USERS.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const bcrypt = require('../../../../functions/node_modules/bcryptjs');
const { openEdgeDb } = require('../../lib/db');
const { buildOperators } = require('../../../../functions/lib/siteCompiler/build');
const { DEFAULT_ROLE_PERMISSIONS } = require('../../../../functions/permissions');
const { INITIAL_USERS } = require('../../../../functions/seedUsers');
const { createLanApi } = require('./index');

const DOOR_ID = 'puerta-1';

function account(username) {
  const found = INITIAL_USERS.find((user) => user.username === username);
  if (!found) throw new Error(username);
  return found;
}

async function listen(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: err.message }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function api(base, urlPath, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  }
  return { status: res.status, data };
}

describe('hub LAN: mustChangePassword bloquea la sesión', { concurrency: false }, () => {
  let edge;
  let httpServer;
  const controllerCalls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-must-change-'));

  before(async () => {
    edge = openEdgeDb(path.join(dir, 'hub.db'), { role: 'hub', deviceId: 'hub-1' });
    const users = [];
    for (const user of INITIAL_USERS) {
      users.push({
        id: user.username.trim().toLowerCase(),
        username: user.username,
        password: await bcrypt.hash(user.password, 4),
        role: user.role,
        active: true,
        mustChangePassword: true,
        passwordVersion: 1
      });
    }
    users.push({
      id: 'operador.ya.cambio',
      username: 'operador.ya.cambio',
      password: await bcrypt.hash('placeholder-operador-listo', 4),
      role: 'guardia',
      active: true,
      mustChangePassword: false,
      passwordVersion: 2
    });
    const operators = buildOperators(users, DEFAULT_ROLE_PERMISSIONS);
    edge.chunks.applyChunk('operators', { operators }, { version: 1, configVersion: 1 });
    edge.chunks.applyChunk('doors', {
      doors: [{ id: DOOR_ID, name: 'Portón', enabled: true, active: true }]
    }, { version: 1, configVersion: 1 });

    const hub = {
      config: { siteId: 'principal' },
      deviceId: 'hub-1',
      now: () => Date.now(),
      log: { warn() {} },
      edge: {
        db: edge.db,
        snapshot: edge.snapshot,
        journal: edge.journal
      },
      controllers: {
        summary() { return { 'ctl-a': { online: true } }; },
        ownerOf() { return { deviceId: 'ctl-a' }; },
        async call(...args) {
          controllerCalls.push(args);
          return { ok: true, status: 200 };
        }
      }
    };
    const lan = createLanApi(hub);
    httpServer = await listen((req, res) => lan.handle(req, res));
  });

  after(async () => {
    if (httpServer) await httpServer.close();
    if (edge) edge.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function loginBootstrap(username) {
    const user = account(username);
    const res = await api(httpServer.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: user.username, password: user.password }
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.mustChangePassword, true);
    assert.equal(typeof res.data.token, 'string');
    return res.data.token;
  }

  function assertBlocked(res) {
    assert.equal(res.status, 403);
    assert.equal(res.data && res.data.code, 'MUST_CHANGE_PASSWORD');
  }

  it('guardia y admin del bootstrap no listan ni abren puertas', async () => {
    for (const username of ['prueba.guardia', 'admin@bacarsa.com.ar', 'prueba.supervisor']) {
      controllerCalls.length = 0;
      const token = await loginBootstrap(username);
      const doors = await api(httpServer.baseUrl, '/api/guard/doors', { token });
      assertBlocked(doors);
      const entries = await api(httpServer.baseUrl, '/api/entries', { token });
      assertBlocked(entries);
      const alarms = await api(httpServer.baseUrl, '/api/guard/alarms', { token });
      assertBlocked(alarms);
      const opened = await api(httpServer.baseUrl, '/api/guard/open-door', {
        method: 'POST',
        token,
        body: { doorId: DOOR_ID, reason: 'apertura_manual_guardia' }
      });
      assert.equal(controllerCalls.length, 0);
      assertBlocked(opened);
      const me = await api(httpServer.baseUrl, '/api/auth/me', { token });
      assertBlocked(me);
    }
  });

  it('un operador que ya cambió la clave sí llega al controlador', async () => {
    controllerCalls.length = 0;
    const res = await api(httpServer.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'operador.ya.cambio', password: 'placeholder-operador-listo' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.mustChangePassword, false);
    const opened = await api(httpServer.baseUrl, '/api/guard/open-door', {
      method: 'POST',
      token: res.data.token,
      body: { doorId: DOOR_ID, reason: 'apertura_manual_guardia' }
    });
    assert.equal(opened.status, 200);
    assert.equal(controllerCalls.length, 1);
    assert.match(String(controllerCalls[0][2]), /puerta-1/);
  });
});
