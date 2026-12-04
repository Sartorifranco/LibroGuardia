/**
 * La marca mustChangePassword tiene que frenar la API, no solo la pantalla.
 * Estas pruebas fallan mientras el login entregue una sesión usable y el
 * middleware `auth` no lea la marca. Pasan cuando toda ruta autenticada, salvo
 * el cambio de contraseña, rechaza esa cuenta y la puerta no se abre.
 *
 * Las contraseñas de este archivo son placeholders de prueba.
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

const TEMP_PASSWORD = 'placeholder-temp-password';
const NEXT_PASSWORD = 'placeholder-next-password';

const denied = (status) => status === 401 || status === 403;

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

describe('mustChangePassword en la API', { concurrency: 1 }, () => {
  let mem;
  let srv;
  const openCalls = [];
  let tempHash;
  let stableHash;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    tempHash = await bcrypt.hash(TEMP_PASSWORD, 4);
    stableHash = await bcrypt.hash(NEXT_PASSWORD, 4);
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          'pendiente.admin': user('admin', {
            username: 'pendiente.admin',
            password: tempHash,
            mustChangePassword: true
          }),
          'pendiente.guardia': user('guardia', {
            username: 'pendiente.guardia',
            password: tempHash,
            mustChangePassword: true
          }),
          'aldia.admin': user('admin', {
            username: 'aldia.admin',
            password: stableHash,
            mustChangePassword: false
          }),
          'rota.admin': user('admin', {
            username: 'rota.admin',
            password: tempHash,
            mustChangePassword: true
          }),
          victima: user('guardia', {
            username: 'victima',
            password: stableHash,
            mustChangePassword: false
          })
        },
        personalMaster: {
          'per-1': { name: 'Persona de planta', idNumber: '30111222', company: 'Planta' }
        }
      },
      stubs: {
        'accessControl.js': {
          manualOpenDoor: async (args) => {
            openCalls.push(args);
            return { ok: true, door: { id: args.doorId || null } };
          },
          evaluatePersonalAccess: async () => ({ authorized: true }),
          processKioskScan: async () => ({ authorized: true }),
          validarAcceso: async () => ({ autorizado: true })
        }
      }
    });
    srv = await startRouters([
      'routes/auth.js',
      'routes/adminUsersRoles.js',
      'routes/masterData.js',
      'routes/access.js',
      'routes/entries.js'
    ]);
  });

  after(async () => {
    await srv.close();
  });

  beforeEach(() => {
    openCalls.length = 0;
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  const login = (username, password) => srv.request('POST', '/api/auth/login', {
    body: { username, password }
  });

  it('una cuenta sin la marca sigue entrando y puede operar', async () => {
    const session = await login('aldia.admin', NEXT_PASSWORD);
    assert.equal(session.status, 200, session.text);
    assert.equal(typeof session.body.token, 'string');
    const token = session.body.token;

    const me = await srv.request('GET', '/api/auth/me', { token });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.body.user.mustChangePassword, false);

    const users = await srv.request('GET', '/api/admin/users', { token });
    assert.equal(users.status, 200, users.text);

    const personal = await srv.request('GET', '/api/master-data/personal', { token });
    assert.equal(personal.status, 200, personal.text);
    assert.ok(personal.body.personal.some((row) => row.id === 'per-1'));

    const book = await srv.request('GET', '/api/entries', { token });
    assert.equal(book.status, 200, book.text);

    const opened = await srv.request('POST', '/api/guard/open-door', {
      token,
      body: { doorId: 'p1', reason: 'control' }
    });
    assert.equal(opened.status, 200, opened.text);
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].username, 'aldia.admin');
    assert.equal(openCalls[0].doorId, 'p1');
  });

  it('login con la marca no habilita puertas, usuarios ni registros de planta', async () => {
    const session = await login('pendiente.admin', TEMP_PASSWORD);
    assert.equal(session.status, 200, session.text);
    const token = session.body.token;
    assert.equal(typeof token, 'string');
    assert.equal(session.body.user.mustChangePassword, true);

    // El login deja el cache de auth caliente. La marca se tiene que ver ahí
    // también: no alcanza con leer el documento solo cuando el cache no está.
    openCalls.length = 0;
    const beforeVictim = mem.getDoc('users', 'victima');
    const opened = await srv.request('POST', '/api/guard/open-door', {
      token,
      body: { doorId: 'p1', reason: 'visita' }
    });
    const edited = await srv.request('PUT', '/api/admin/users/victima', {
      token,
      body: { active: false, role: 'monitoreo', password: 'placeholder-taken-over' }
    });
    const victimNow = mem.getDoc('users', 'victima');
    assert.equal(openCalls.length, 0, `open=${opened.status} edit=${edited.status} victimActive=${victimNow && victimNow.active}`);
    assert.ok(denied(opened.status), `open ${opened.status} ${opened.text}`);
    assert.deepEqual(victimNow, beforeVictim);
    assert.ok(denied(edited.status), `edit ${edited.status} ${edited.text}`);

    const me = await srv.request('GET', '/api/auth/me', { token });
    assert.ok(denied(me.status), `me ${me.status} ${me.text}`);

    const users = await srv.request('GET', '/api/admin/users', { token });
    assert.ok(denied(users.status), `users ${users.status} ${users.text}`);
    assert.equal(users.body?.users, undefined);

    const personal = await srv.request('GET', '/api/master-data/personal', { token });
    assert.ok(denied(personal.status), `personal ${personal.status} ${personal.text}`);
    assert.equal(JSON.stringify(personal.body || {}).includes('Persona de planta'), false);

    const book = await srv.request('GET', '/api/entries', { token });
    assert.ok(denied(book.status), `entries ${book.status} ${book.text}`);

    // Misma sesión, cache vencido a propósito: el documento sigue marcado.
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
    const again = await srv.request('GET', '/api/auth/me', { token });
    assert.ok(denied(again.status), `me tras releer ${again.status} ${again.text}`);
    const openedAgain = await srv.request('POST', '/api/guard/open-door', {
      token,
      body: { doorId: 'p1', reason: 'visita' }
    });
    assert.ok(denied(openedAgain.status), `open tras releer ${openedAgain.status}`);
    assert.equal(openCalls.length, 0);
  });

  it('un guardia marcado tampoco abre la puerta ni lee el personal', async () => {
    const session = await login('pendiente.guardia', TEMP_PASSWORD);
    assert.equal(session.status, 200, session.text);
    const token = session.body.token;

    const personal = await srv.request('GET', '/api/master-data/personal', { token });
    assert.ok(denied(personal.status), `personal ${personal.status} ${personal.text}`);

    openCalls.length = 0;
    const opened = await srv.request('POST', '/api/guard/open-door', {
      token,
      body: { doorId: 'p1', reason: 'visita' }
    });
    assert.ok(denied(opened.status), `open ${opened.status} ${opened.text}`);
    assert.equal(openCalls.length, 0);
  });

  it('el cambio de contraseña sigue permitido y deja inválida la sesión anterior', async () => {
    const session = await login('rota.admin', TEMP_PASSWORD);
    assert.equal(session.status, 200, session.text);
    const token = session.body.token;

    const changed = await srv.request('POST', '/api/auth/change-password', {
      token,
      body: { currentPassword: TEMP_PASSWORD, newPassword: NEXT_PASSWORD }
    });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.body.user.mustChangePassword, false);
    assert.equal(mem.getDoc('users', 'rota.admin').mustChangePassword, false);
    assert.equal(mem.getDoc('users', 'rota.admin').passwordVersion, 2);

    const stale = await srv.request('GET', '/api/auth/me', { token });
    assert.equal(stale.status, 401, stale.text);

    const oldLogin = await login('rota.admin', TEMP_PASSWORD);
    assert.equal(oldLogin.status, 400, oldLogin.text);
    assert.equal(oldLogin.body.token, undefined);

    const fresh = await login('rota.admin', NEXT_PASSWORD);
    assert.equal(fresh.status, 200, fresh.text);
    const me = await srv.request('GET', '/api/auth/me', { token: fresh.body.token });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.body.user.mustChangePassword, false);

    openCalls.length = 0;
    const opened = await srv.request('POST', '/api/guard/open-door', {
      token: fresh.body.token,
      body: { doorId: 'p1', reason: 'ya-cambio' }
    });
    assert.equal(opened.status, 200, opened.text);
    assert.equal(openCalls.length, 1);
  });
});
