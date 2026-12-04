/**
 * Spec del fallo: el bootstrap deja cuentas con contraseña publicada y
 * mustChangePassword, pero el middleware acepta el token en cualquier ruta.
 * Estas pruebas fallan mientras eso siga así. Tienen que pasar cuando, con
 * esa bandera, solo se permita POST /api/auth/change-password (código
 * MUST_CHANGE_PASSWORD en el resto) y, después de cambiarla, la sesión nueva
 * vuelva a operar. La contraseña publicada se toma de INITIAL_USERS; no se
 * copia acá.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const {
  setupHarness,
  startRouters,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const PLACEHOLDER_NEW_PASSWORD = 'placeholder-nueva-clave';
const PLACEHOLDER_CREATED_USER = 'cuenta.nueva.placeholder';
const PLACEHOLDER_CREATED_PASSWORD = 'placeholder-usuario-nuevo';
const PLACEHOLDER_READY_USER = 'operador.ya.cambio';
const PLACEHOLDER_READY_PASSWORD = 'placeholder-operador-listo';

const DOOR_BODY = {
  doors: [{ id: 'puerta-1', name: 'Portón de prueba' }],
  defaultDoorId: 'puerta-1',
  airlockGroups: []
};

const entryCount = async (mem) => {
  const snap = await mem.db.collection('entries').get();
  return snap.size;
};

describe('bootstrap: la API no opera mientras mustChangePassword', { concurrency: false }, () => {
  let mem;
  let srv;
  let accounts;
  const openCalls = [];
  const prevSecret = process.env.JWT_SECRET;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      stubs: {
        'accessControl.js': {
          manualOpenDoor: async (args) => {
            openCalls.push(args);
            return { ok: true, door: { id: args.doorId || 'puerta-1' } };
          },
          triggerAccessIfAuthorized: async () => ({ authorized: false, reason: 'test' }),
          processKioskScan: async () => ({ authorized: false }),
          validarAcceso: async () => ({ autorizado: false }),
          evaluatePersonalAccess: async () => ({ authorized: false })
        }
      }
    });
    const { seedInitialUsers, INITIAL_USERS } = require('../seedUsers');
    await seedInitialUsers();
    accounts = INITIAL_USERS;
    const readyHash = await bcrypt.hash(PLACEHOLDER_READY_PASSWORD, 4);
    mem.setDoc('users', PLACEHOLDER_READY_USER, {
      username: PLACEHOLDER_READY_USER,
      password: readyHash,
      role: 'guardia',
      active: true,
      mustChangePassword: false,
      passwordVersion: 2
    });
    srv = await startRouters([
      'routes/auth.js',
      'routes/adminUsersRoles.js',
      'routes/access.js',
      'routes/entries.js',
      'routes/edge.js'
    ]);
  });

  after(async () => {
    await srv.close();
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  });

  beforeEach(() => {
    openCalls.length = 0;
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  const account = (username) => {
    const found = accounts.find((user) => user.username === username);
    assert.ok(found, username);
    return found;
  };

  const login = async (username, password) => srv.request('POST', '/api/auth/login', {
    body: { username, password }
  });

  const loginBootstrap = async (username) => {
    const user = account(username);
    const res = await login(user.username, user.password);
    assert.equal(res.status, 200);
    assert.equal(res.body.user.mustChangePassword, true);
    assert.equal(typeof res.body.token, 'string');
    assert.ok(res.body.token.length > 0);
    return res.body.token;
  };

  const assertBlocked = (res) => {
    assert.equal(res.status, 403);
    assert.equal(res.body && res.body.code, 'MUST_CHANGE_PASSWORD');
  };

  it('el login de cada cuenta inicial entrega token y la sesión no sirve para /me', async () => {
    for (const user of accounts) {
      const token = await loginBootstrap(user.username);
      const me = await srv.request('GET', '/api/auth/me', { token });
      assertBlocked(me);
      const stored = mem.getDoc('users', user.username.trim().toLowerCase());
      assert.equal(stored.mustChangePassword, true);
      assert.equal(stored.active, true);
    }
  });

  it('el administrador inicial no administra usuarios ni guarda puertas ni las abre', async () => {
    const token = await loginBootstrap('admin@bacarsa.com.ar');
    const beforeUsers = mem.hasDoc('users', PLACEHOLDER_CREATED_USER);
    const beforeDoors = mem.getDoc('settings', 'doorsConfig');

    const list = await srv.request('GET', '/api/admin/users', { token });
    assertBlocked(list);

    const created = await srv.request('POST', '/api/admin/users', {
      token,
      body: {
        username: PLACEHOLDER_CREATED_USER,
        password: PLACEHOLDER_CREATED_PASSWORD,
        role: 'guardia'
      }
    });
    assertBlocked(created);
    assert.equal(mem.hasDoc('users', PLACEHOLDER_CREATED_USER), beforeUsers);

    const doors = await srv.request('PUT', '/api/admin/doors-config', {
      token,
      body: DOOR_BODY
    });
    assertBlocked(doors);
    assert.deepEqual(mem.getDoc('settings', 'doorsConfig'), beforeDoors);

    const readDoors = await srv.request('GET', '/api/admin/doors-config', { token });
    assertBlocked(readDoors);

    const opened = await srv.request('POST', '/api/guard/open-door', {
      token,
      body: { doorId: 'puerta-1', reason: 'apertura_manual_guardia' }
    });
    assert.equal(openCalls.length, 0);
    assertBlocked(opened);
  });

  it('las cuentas de prueba abren puertas y anotan entradas solo después de cambiar la clave', async () => {
    const guardia = await loginBootstrap('prueba.guardia');
    const beforeEntries = await entryCount(mem);
    const opened = await srv.request('POST', '/api/guard/open-door', {
      token: guardia,
      body: { doorId: 'puerta-1', reason: 'apertura_manual_guardia' }
    });
    assert.equal(openCalls.length, 0);
    assertBlocked(opened);

    mem.setDoc('settings', 'doorsConfig', {
      version: 1,
      defaultDoorId: 'puerta-1',
      doors: [{
        id: 'puerta-1',
        name: 'Portón',
        active: true,
        controllerId: 'ctl-a',
        manualOpenAllowed: true
      }],
      airlockGroups: []
    });
    const remote = await srv.request('POST', '/api/guard/doors/puerta-1/remote-open', {
      token: guardia,
      body: { reason: 'apertura_remota' }
    });
    assertBlocked(remote);
    const commands = await mem.db.collection('sites/principal/commands').get();
    assert.equal(commands.size, 0);

    const noted = await srv.request('POST', '/api/entries', {
      token: guardia,
      body: { type: 'novedad', description: 'intento con clave de bootstrap' }
    });
    assertBlocked(noted);
    assert.equal(await entryCount(mem), beforeEntries);

    const monitoreo = await loginBootstrap('prueba.monitoreo');
    const notedMonitoreo = await srv.request('POST', '/api/entries', {
      token: monitoreo,
      body: { type: 'novedad', description: 'intento de monitoreo' }
    });
    assertBlocked(notedMonitoreo);
    assert.equal(await entryCount(mem), beforeEntries);

    const supervisor = await loginBootstrap('prueba.supervisor');
    const created = await srv.request('POST', '/api/admin/users', {
      token: supervisor,
      body: {
        username: PLACEHOLDER_CREATED_USER,
        password: PLACEHOLDER_CREATED_PASSWORD,
        role: 'guardia'
      }
    });
    assertBlocked(created);
    assert.equal(mem.hasDoc('users', PLACEHOLDER_CREATED_USER), false);
    const openedSupervisor = await srv.request('POST', '/api/guard/open-door', {
      token: supervisor,
      body: { doorId: 'puerta-1' }
    });
    assert.equal(openCalls.length, 0);
    assertBlocked(openedSupervisor);
  });

  it('una cuenta que ya cambió la clave sigue operando', async () => {
    const res = await login(PLACEHOLDER_READY_USER, PLACEHOLDER_READY_PASSWORD);
    assert.equal(res.status, 200);
    assert.equal(res.body.user.mustChangePassword, false);
    const opened = await srv.request('POST', '/api/guard/open-door', {
      token: res.body.token,
      body: { doorId: 'puerta-1', reason: 'apertura_manual_guardia' }
    });
    assert.equal(opened.status, 200);
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].doorId, 'puerta-1');
    assert.equal(openCalls[0].username, PLACEHOLDER_READY_USER);
  });

  it('change-password sigue disponible y después la clave publicada ya no entra', async () => {
    const user = account('sistemas.ti@bacarsa.com.ar');
    const token = await loginBootstrap(user.username);
    const blocked = await srv.request('GET', '/api/admin/users', { token });
    assertBlocked(blocked);

    const changed = await srv.request('POST', '/api/auth/change-password', {
      token,
      body: {
        currentPassword: user.password,
        newPassword: PLACEHOLDER_NEW_PASSWORD
      }
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.user.mustChangePassword, false);
    const stored = mem.getDoc('users', user.username);
    assert.equal(stored.mustChangePassword, false);
    assert.equal(await bcrypt.compare(PLACEHOLDER_NEW_PASSWORD, stored.password), true);

    const stale = await srv.request('GET', '/api/admin/users', { token });
    assert.equal(stale.status, 401);

    const oldLogin = await login(user.username, user.password);
    assert.equal(oldLogin.status, 400);

    const fresh = await login(user.username, PLACEHOLDER_NEW_PASSWORD);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.user.mustChangePassword, false);
    const list = await srv.request('GET', '/api/admin/users', { token: fresh.body.token });
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.users));
  });
});
