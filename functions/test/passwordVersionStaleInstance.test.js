/**
 * Revocación de sesión cuando el cache de passwordVersion queda viejo.
 * Cada instancia de Cloud Functions tiene su propio Map: la que escribe
 * actualiza el suyo, las demás siguen autorizando el token anterior.
 * Estos tests fallan mientras eso siga pasando y pasan cuando una
 * instancia que ya cacheó al usuario rechaza el token viejo.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const bcrypt = require('bcryptjs');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const FUNCTIONS_DIR = path.resolve(__dirname, '..');
const AUTH_FILE = path.join(FUNCTIONS_DIR, 'middleware', 'auth.js');
const FIRESTORE_FILE = path.join(FUNCTIONS_DIR, 'firestore.js');

const CURRENT_PASSWORD = 'placeholder-actual';
const NEXT_PASSWORD = 'placeholder-nueva-9';

const userDoc = (role, extra = {}) => ({
  username: extra.username || extra.id,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

const createProcessSandbox = () => {
  const sandbox = {
    console,
    Buffer,
    process,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    performance,
    Date,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Proxy,
    Reflect,
    Symbol,
    Error,
    TypeError,
    RangeError,
    ReferenceError,
    SyntaxError,
    Number,
    String,
    Boolean,
    Object,
    Array,
    JSON,
    Math,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    __modules: new Map()
  };
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return sandbox;
};

const loadInSandbox = (sandbox, filename) => {
  const resolved = path.resolve(filename);
  const cached = sandbox.__modules.get(resolved);
  if (cached) return cached.exports;

  const module = { exports: {} };
  sandbox.__modules.set(resolved, module);
  const dirname = path.dirname(resolved);
  const localRequire = createRequire(resolved);
  const sandboxRequire = (id) => {
    const abs = localRequire.resolve(id);
    if (abs === FIRESTORE_FILE) {
      const stub = require.cache[abs];
      if (!stub) throw new Error('Falta el Firestore de prueba');
      return stub.exports;
    }
    if (abs.includes(`${path.sep}node_modules${path.sep}`)) return localRequire(id);
    return loadInSandbox(sandbox, abs);
  };

  const source = fs.readFileSync(resolved, 'utf8');
  const wrapper = vm.runInContext(
    `(function (exports, require, module, __filename, __dirname) {\n${source}\n})`,
    sandbox,
    { filename: resolved }
  );
  wrapper(module.exports, sandboxRequire, module, resolved, dirname);
  return module.exports;
};

const mockRes = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  }
});

const headerReq = (token) => ({
  header(name) {
    if (String(name).toLowerCase() === 'authorization') return `Bearer ${token}`;
    return undefined;
  },
  body: { doorId: 'puerta-1' }
});

/**
 * Corre el auth real de otra instancia y, si lo deja pasar, los mismos
 * atajos de administrador que usa la API (permiso, cualquiera de una lista,
 * y el permiso de forzar el estanco).
 */
const authorizeOn = async (authMod, token) => {
  const req = headerReq(token);
  const res = mockRes();
  let handlerRan = false;
  await authMod.auth(req, res, () => { handlerRan = true; });
  if (!handlerRan) {
    return { handlerRan: false, status: res.statusCode, body: res.body };
  }
  handlerRan = false;
  const gates = [
    authMod.requirePermission('access.manual_open'),
    authMod.requirePermission('users.edit'),
    authMod.requireAnyPermission(['master.personal.read', 'access.control'])
  ];
  for (const gate of gates) {
    let passed = false;
    await gate(req, res, () => { passed = true; });
    if (passed) handlerRan = true;
  }
  if (await authMod.userHasAnyPermission(req, ['puertas.estanco.forzar'])) {
    handlerRan = true;
  }
  return { handlerRan, status: res.statusCode, body: res.body };
};

const assertRefused = (result, label) => {
  assert.equal(result.handlerRan, false, `${label}: la acción no debe ejecutarse`);
  assert.ok(
    result.status === 401 || result.status === 403,
    `${label}: se esperaba rechazo y la respuesta fue ${result.status}`
  );
};

describe('cache de passwordVersion entre instancias', () => {
  let mem;
  let srv;
  let otherAuth;
  let otherPasswordVersion;
  let passwordHash;
  const prevSecret = process.env.JWT_SECRET;

  const actorToken = () => signTestToken({ id: 'admin', username: 'admin', role: 'admin' });

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    passwordHash = await bcrypt.hash(CURRENT_PASSWORD, 4);
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          admin: userDoc('admin', { id: 'admin', username: 'admin' })
        }
      }
    });
    srv = await startRouters([
      'routes/auth.js',
      'routes/adminUsersRoles.js',
      'routes/lectores.js'
    ]);
    const sandbox = createProcessSandbox();
    otherAuth = loadInSandbox(sandbox, AUTH_FILE);
    otherPasswordVersion = loadInSandbox(
      sandbox,
      path.join(FUNCTIONS_DIR, 'lib', 'passwordVersion.js')
    );
  });

  after(async () => {
    if (srv) await srv.close();
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  });

  beforeEach(() => {
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
    otherPasswordVersion._clearPasswordVersionCacheForTests();
    require('../lib/lectores').clearKioskDoorsCache();
    mem.setDoc('users', 'admin', userDoc('admin', { id: 'admin', username: 'admin' }));
  });

  const resetUser = (id, role, extra = {}) => {
    mem.setDoc('users', id, userDoc(role, {
      id,
      username: id,
      password: passwordHash,
      ...extra
    }));
  };

  const warmOther = async (id) => {
    const state = await otherPasswordVersion.resolveUserAuthState(mem.db, id);
    assert.equal(state.version, 1);
    assert.equal(state.active, true);
  };

  const tokenFor = (id, role) => signTestToken({
    id,
    username: id,
    role,
    passwordVersion: 1
  });

  it('otra instancia rechaza el token viejo después de cambiar la propia contraseña', async () => {
    resetUser('rev.pass', 'admin');
    const oldToken = tokenFor('rev.pass', 'admin');
    await warmOther('rev.pass');
    assert.equal((await authorizeOn(otherAuth, oldToken)).handlerRan, true);

    const changed = await srv.request('POST', '/api/auth/change-password', {
      token: oldToken,
      body: { currentPassword: CURRENT_PASSWORD, newPassword: NEXT_PASSWORD }
    });
    assert.equal(changed.status, 200, changed.body && changed.body.message);
    assert.equal(mem.getDoc('users', 'rev.pass').passwordVersion, 2);

    assertRefused(await authorizeOn(otherAuth, oldToken), 'cambio propio');

    const fresh = signTestToken({
      id: 'rev.pass',
      username: 'rev.pass',
      role: 'admin',
      passwordVersion: 2
    });
    assert.equal((await authorizeOn(otherAuth, fresh)).handlerRan, true);
  });

  it('otra instancia rechaza el token viejo después de que un admin resetea la contraseña', async () => {
    resetUser('rev.reset', 'admin');
    const oldToken = tokenFor('rev.reset', 'admin');
    await warmOther('rev.reset');
    assert.equal((await authorizeOn(otherAuth, oldToken)).handlerRan, true);

    const changed = await srv.request('PUT', '/api/admin/users/rev.reset', {
      token: actorToken(),
      body: { password: NEXT_PASSWORD }
    });
    assert.equal(changed.status, 200, changed.body && changed.body.message);
    assert.equal(mem.getDoc('users', 'rev.reset').passwordVersion, 2);

    assertRefused(await authorizeOn(otherAuth, oldToken), 'reset de admin');
  });

  it('otra instancia rechaza al administrador desactivado', async () => {
    resetUser('rev.off', 'admin');
    const oldToken = tokenFor('rev.off', 'admin');
    await warmOther('rev.off');
    assert.equal((await authorizeOn(otherAuth, oldToken)).handlerRan, true);

    const changed = await srv.request('PUT', '/api/admin/users/rev.off', {
      token: actorToken(),
      body: { active: false }
    });
    assert.equal(changed.status, 200, changed.body && changed.body.message);
    assert.equal(mem.getDoc('users', 'rev.off').active, false);
    assert.equal(mem.getDoc('users', 'rev.off').passwordVersion, 2);

    assertRefused(await authorizeOn(otherAuth, oldToken), 'desactivar');
  });

  it('otra instancia no deja abrir puertas ni editar usuarios con el token del admin ya rebajado', async () => {
    resetUser('rev.role', 'admin');
    const oldToken = tokenFor('rev.role', 'admin');
    await warmOther('rev.role');
    assert.equal((await authorizeOn(otherAuth, oldToken)).handlerRan, true);

    const changed = await srv.request('PUT', '/api/admin/users/rev.role', {
      token: actorToken(),
      body: { role: 'monitoreo' }
    });
    assert.equal(changed.status, 200, changed.body && changed.body.message);
    assert.equal(mem.getDoc('users', 'rev.role').role, 'monitoreo');
    assert.equal(mem.getDoc('users', 'rev.role').passwordVersion, 2);

    assertRefused(await authorizeOn(otherAuth, oldToken), 'rebaja de rol');
  });

  it('otra instancia rechaza el token de un usuario eliminado antes de reclamar una apertura', async () => {
    resetUser('kiosk.borrado', 'kiosk_puerta');
    mem.setDoc('lectores', 'lector-borrado', {
      nombre: 'Lector borrado',
      doorId: 'puerta-1',
      readerId: 'r1',
      usuarioSistemaId: 'kiosk.borrado'
    });
    mem.setDoc('pending_local_opens', 'open-borrado', {
      doorId: 'puerta-1',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      localRelay: { driver: 'sr201', host: '127.0.0.1' },
      reason: 'manual_open'
    });
    const oldToken = tokenFor('kiosk.borrado', 'kiosk_puerta');
    await warmOther('kiosk.borrado');

    const removed = await srv.request('DELETE', '/api/admin/users/kiosk.borrado', {
      token: actorToken()
    });
    assert.equal(removed.status, 200, removed.body && removed.body.message);
    assert.equal(mem.hasDoc('users', 'kiosk.borrado'), false);

    const req = headerReq(oldToken);
    const res = mockRes();
    let passed = false;
    await otherAuth.auth(req, res, () => { passed = true; });
    if (passed) {
      const { claimPendingLocalOpens } = require('../lib/pendingLocalOpens');
      const { listDoorIdsForKioskUser } = require('../lib/lectores');
      const allowedDoorIds = await listDoorIdsForKioskUser('kiosk.borrado');
      await claimPendingLocalOpens('puerta-1', { allowedDoorIds });
    }
    assert.equal(passed, false, 'el token del usuario eliminado no debe autenticar');
    assert.equal(res.statusCode, 401);
    assert.equal(mem.hasDoc('pending_local_opens', 'open-borrado'), true);
  });

  it('la misma instancia rechaza al kiosk después de regenerar credenciales, sin borrar la cola', async () => {
    resetUser('kiosk.puerta', 'kiosk_puerta');
    mem.setDoc('lectores', 'lector-1', {
      nombre: 'Lector 1',
      doorId: 'puerta-1',
      readerId: 'r1',
      usuarioSistemaId: 'kiosk.puerta'
    });
    mem.setDoc('pending_local_opens', 'open-1', {
      doorId: 'puerta-1',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      localRelay: { driver: 'sr201', host: '127.0.0.1' },
      reason: 'manual_open'
    });

    const passwordVersion = require('../lib/passwordVersion');
    const warmed = await passwordVersion.resolveUserAuthState(mem.db, 'kiosk.puerta');
    assert.equal(warmed.version, 1);
    const oldToken = tokenFor('kiosk.puerta', 'kiosk_puerta');

    const before = await srv.request('POST', '/api/lectores/claim-pending-opens', {
      token: oldToken,
      body: { doorId: 'puerta-1' }
    });
    assert.equal(before.status, 200);
    assert.equal(mem.hasDoc('pending_local_opens', 'open-1'), false);
    mem.setDoc('pending_local_opens', 'open-1', {
      doorId: 'puerta-1',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      localRelay: { driver: 'sr201', host: '127.0.0.1' },
      reason: 'manual_open'
    });

    const rotated = await srv.request('POST', '/api/admin/lectores/lector-1/regenerate-credentials', {
      token: actorToken()
    });
    assert.equal(rotated.status, 200, rotated.body && rotated.body.message);
    assert.equal(mem.getDoc('users', 'kiosk.puerta').passwordVersion, 2);

    const after = await srv.request('POST', '/api/lectores/claim-pending-opens', {
      token: oldToken,
      body: { doorId: 'puerta-1' }
    });
    assert.equal(after.status, 401);
    assert.equal(mem.hasDoc('pending_local_opens', 'open-1'), true);
  });

  it('otra instancia rechaza al kiosk después de regenerar credenciales', async () => {
    resetUser('kiosk.otra', 'kiosk_puerta');
    mem.setDoc('lectores', 'lector-2', {
      nombre: 'Lector 2',
      doorId: 'puerta-2',
      readerId: 'r2',
      usuarioSistemaId: 'kiosk.otra'
    });
    const oldToken = tokenFor('kiosk.otra', 'kiosk_puerta');
    await warmOther('kiosk.otra');
    const beforeReq = headerReq(oldToken);
    const beforeRes = mockRes();
    let beforePassed = false;
    await otherAuth.auth(beforeReq, beforeRes, () => { beforePassed = true; });
    assert.equal(beforePassed, true);

    const rotated = await srv.request('POST', '/api/admin/lectores/lector-2/regenerate-credentials', {
      token: actorToken()
    });
    assert.equal(rotated.status, 200, rotated.body && rotated.body.message);
    assert.equal(mem.getDoc('users', 'kiosk.otra').passwordVersion, 2);

    const req = headerReq(oldToken);
    const res = mockRes();
    let passed = false;
    await otherAuth.auth(req, res, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(res.statusCode, 401);
  });
});
