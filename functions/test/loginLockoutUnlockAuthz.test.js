/**
 * Destrabe de login: el mismo usuario que se autoriza es el que se destraba.
 *
 * Estas pruebas fallan mientras el endpoint de usuarios borra el bloqueo
 * de cualquiera (incluido el administrador) sin el chequeo de rol que sí
 * usa la edición. Pasan cuando ese chequeo se aplica al usuario de la URL
 * y quien solo administra lectores solo puede destrabar el kiosk vinculado.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');
const {
  userDocId,
  userIpDocId,
  isTechnicalAccount,
  MAX_FAILED_ATTEMPTS
} = require('../lib/loginRateLimit');

const PLACEHOLDER_PASSWORD = 'placeholder-not-a-secret';
const WRONG_GUESS = 'placeholder-wrong-guess';
const CLIENT_IPS = ['127.0.0.1', '::ffff:127.0.0.1', '::1'];

const tokenFor = (id, role) => signTestToken({ id, role, passwordVersion: 1 });

const account = (id, role, extra = {}) => ({
  username: id,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

describe('destrabe de login: rol del objetivo y misma cuenta', () => {
  let mem;
  let srv;
  let passwordHash;

  const login = (username, password) => srv.request('POST', '/api/auth/login', {
    body: { username, password }
  });

  const clearUser = (id, token, body) => srv.request(
    'POST',
    `/api/admin/users/${encodeURIComponent(id)}/clear-login-failures`,
    { token, body: body === undefined ? {} : body }
  );

  const humanLockId = (username) => userDocId(username);

  const humanLocked = (username) => mem.hasDoc('loginRateLimits', humanLockId(username));

  const technicalLockIds = (username) => CLIENT_IPS
    .map((ip) => userIpDocId(username, ip))
    .filter((id) => mem.hasDoc('loginRateLimits', id));

  const isLocked = (username, role) => (
    isTechnicalAccount({ username, role })
      ? technicalLockIds(username).length > 0
      : humanLocked(username)
  );

  const lockByGuesses = async (username) => {
    let last;
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      last = await login(username, WRONG_GUESS);
    }
    assert.equal(last.status, 429, `${username} no quedó bloqueado tras ${MAX_FAILED_ATTEMPTS} intentos: ${last.status} ${last.text}`);
    const again = await login(username, WRONG_GUESS);
    assert.equal(again.status, 429, `${username}: el intento siguiente al bloqueo no fue rechazado (${again.status})`);
    return again;
  };

  const assertStillLocked = async (username, role) => {
    assert.equal(isLocked(username, role), true, `${username}: el documento de bloqueo no tiene que borrarse`);
    const wrong = await login(username, WRONG_GUESS);
    assert.equal(wrong.status, 429, `${username}: un intento nuevo tiene que seguir bloqueado, llegó ${wrong.status} ${wrong.text}`);
    const correct = await login(username, PLACEHOLDER_PASSWORD);
    assert.equal(correct.status, 429, `${username}: la contraseña correcta no puede abrir sesión mientras el bloqueo sigue`);
    assert.equal(correct.body?.token, undefined);
    assert.equal(correct.body?.user, undefined);
  };

  const assertUnlocked = async (username, role) => {
    assert.equal(isLocked(username, role), false, `${username}: el bloqueo de esa cuenta tiene que desaparecer`);
    const wrong = await login(username, WRONG_GUESS);
    assert.equal(wrong.status, 400, `${username}: sin bloqueo el intento incorrecto es credencial inválida, llegó ${wrong.status} ${wrong.text}`);
  };

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    passwordHash = await bcrypt.hash(PLACEHOLDER_PASSWORD, 4);
    const withPassword = (id, role, extra) => account(id, role, { password: passwordHash, ...extra });
    const roles = defaultRoleDocs({
      operador: ['entries.create', 'entries.view'],
      tecnico_plus: ['entries.view', 'access.doors.manage'],
      tecnico_lectores: ['lectores.manage'],
      kiosk_puerta: ['access.kiosk']
    });
    mem = setupHarness({
      initial: {
        roles,
        users: {
          admin: withPassword('admin', 'admin'),
          supervisor: account('supervisor', 'supervisor'),
          supervisor_lectores: account('supervisor_lectores', 'supervisor', {
            permissions: ['lectores.manage']
          }),
          guardia: withPassword('guardia', 'guardia'),
          guardia_editor: account('guardia_editor', 'guardia', { permissions: ['users.edit'] }),
          monitoreo: withPassword('monitoreo', 'monitoreo'),
          operador: withPassword('operador', 'operador'),
          jefe2: withPassword('jefe2', 'supervisor'),
          amplio: withPassword('amplio', 'tecnico_plus'),
          tecnico: account('tecnico', 'tecnico_lectores'),
          puesto1: withPassword('puesto1', 'kiosk_puerta', { permissions: ['access.kiosk'] }),
          puesto2: withPassword('puesto2', 'kiosk_puerta', { permissions: ['access.kiosk'] }),
          'kiosk.puerta1': withPassword('kiosk.puerta1', 'kiosk_puerta', { permissions: ['access.kiosk'] }),
          'kiosk.suelto': withPassword('kiosk.suelto', 'kiosk_puerta', { permissions: ['access.kiosk'] })
        },
        lectores: {
          'lector-puesto1': {
            nombre: 'Puesto 1',
            doorId: 'p1',
            readerId: 'r1',
            direction: 'ambos',
            usuarioSistemaId: 'puesto1'
          },
          'lector-kiosk': {
            nombre: 'Kiosk puerta 1',
            doorId: 'p1',
            readerId: 'r2',
            direction: 'ambos',
            usuarioSistemaId: 'kiosk.puerta1'
          },
          // Un lector no convierte en kiosk a la cuenta que señala.
          'lector-admin': {
            nombre: 'Apunta al administrador',
            doorId: 'p1',
            readerId: 'r3',
            direction: 'ambos',
            usuarioSistemaId: 'admin'
          }
        }
      }
    });
    const patchRole = (id, extra) => {
      mem.setDoc('roles', id, { ...mem.getDoc('roles', id), ...extra });
    };
    patchRole('supervisor', { dashboardProfile: 'supervisor', isSystem: true });
    patchRole('guardia', { dashboardProfile: 'guardia', isSystem: true });
    patchRole('monitoreo', { dashboardProfile: 'monitoreo', isSystem: true });
    patchRole('admin', { dashboardProfile: 'admin', isSystem: true });
    patchRole('kiosk_puerta', { dashboardProfile: 'operational', isSystem: false });
    patchRole('tecnico_lectores', { dashboardProfile: 'operational', isSystem: false });
    patchRole('tecnico_plus', { dashboardProfile: 'operational', isSystem: false });
    patchRole('operador', { dashboardProfile: 'operational', isSystem: false });

    srv = await startRouters([
      'routes/auth.js',
      'routes/adminUsersRoles.js',
      'routes/lectores.js'
    ]);
  });

  after(async () => { await srv.close(); });

  beforeEach(async () => {
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
    const names = [
      'admin', 'guardia', 'monitoreo', 'operador', 'jefe2', 'amplio',
      'puesto1', 'puesto2', 'kiosk.puerta1', 'kiosk.suelto', 'supervisor'
    ];
    for (const name of names) {
      await mem.db.collection('loginRateLimits').doc(humanLockId(name)).delete();
      for (const ip of CLIENT_IPS) {
        await mem.db.collection('loginRateLimits').doc(userIpDocId(name, ip)).delete();
      }
    }
  });

  it('el supervisor no destraba al administrador ni obtiene su sesión', async () => {
    await lockByGuesses('admin');
    await lockByGuesses('guardia');
    const hashBefore = mem.getDoc('users', 'admin').password;

    const edit = await srv.request('PUT', '/api/admin/users/admin', {
      token: tokenFor('supervisor', 'supervisor'),
      body: { password: PLACEHOLDER_PASSWORD, active: false, role: 'guardia' }
    });
    assert.equal(edit.status, 403, edit.text);
    assert.equal(mem.getDoc('users', 'admin').password, hashBefore);
    assert.equal(mem.getDoc('users', 'admin').active, true);
    assert.equal(mem.getDoc('users', 'admin').role, 'admin');

    const remove = await srv.request('DELETE', '/api/admin/users/admin', {
      token: tokenFor('supervisor', 'supervisor')
    });
    assert.equal(remove.status, 403, remove.text);
    assert.equal(mem.hasDoc('users', 'admin'), true);

    const clear = await clearUser('admin', tokenFor('supervisor', 'supervisor'), {
      username: 'guardia',
      id: 'guardia',
      role: 'guardia'
    });
    assert.equal(
      clear.status,
      403,
      `el destrabe del administrador tiene que rechazarse sin borrar el bloqueo; status=${clear.status} bloqueoAdmin=${humanLocked('admin')} bloqueoGuardia=${humanLocked('guardia')} cuerpo=${clear.text}`
    );
    assert.equal(humanLocked('admin'), true);
    assert.equal(humanLocked('guardia'), true);
    assert.equal(mem.getDoc('users', 'admin').password, hashBefore);
    await assertStillLocked('admin', 'admin');

    const again = await clearUser('Admin', tokenFor('supervisor', 'supervisor'), {
      username: 'guardia'
    });
    assert.equal(again.status, 403, again.text);
    assert.equal(humanLocked('admin'), true);
    assert.equal(humanLocked('guardia'), true);
    await assertStillLocked('admin', 'admin');
  });

  it('el supervisor no destraba otras cuentas que tampoco puede administrar', async () => {
    await lockByGuesses('jefe2');
    await lockByGuesses('amplio');
    await lockByGuesses('guardia');

    for (const id of ['jefe2', 'amplio']) {
      const clear = await clearUser(id, tokenFor('supervisor', 'supervisor'), {
        username: 'guardia',
        role: 'guardia'
      });
      assert.equal(
        clear.status,
        403,
        `${id}: status=${clear.status} bloqueo=${humanLocked(id)} guardia=${humanLocked('guardia')} cuerpo=${clear.text}`
      );
      assert.equal(humanLocked(id), true);
      assert.equal(humanLocked('guardia'), true);
      await assertStillLocked(id, mem.getDoc('users', id).role);
    }
  });

  it('users.edit en un rol que no administra, o sumado a lectores.manage, no destraba al administrador', async () => {
    await lockByGuesses('admin');
    await lockByGuesses('puesto1');
    const callers = [
      ['guardia_editor', 'guardia'],
      ['supervisor_lectores', 'supervisor']
    ];
    for (const [id, role] of callers) {
      const clear = await clearUser('admin', tokenFor(id, role), {
        username: 'puesto1',
        role: 'kiosk_puerta'
      });
      assert.equal(
        clear.status,
        403,
        `${id}: status=${clear.status} bloqueoAdmin=${humanLocked('admin')} bloqueoPuesto=${isLocked('puesto1', 'kiosk_puerta')} cuerpo=${clear.text}`
      );
      assert.equal(humanLocked('admin'), true);
      assert.equal(isLocked('puesto1', 'kiosk_puerta'), true);
    }
    await assertStillLocked('admin', 'admin');
    await assertStillLocked('puesto1', 'kiosk_puerta');
  });

  it('quien solo administra lectores no destraba humanos, kiosks sueltos ni al administrador apuntado por un lector', async () => {
    await lockByGuesses('admin');
    await lockByGuesses('guardia');
    await lockByGuesses('puesto1');
    await lockByGuesses('puesto2');
    await lockByGuesses('kiosk.suelto');
    const targets = [
      ['admin', 'admin'],
      ['guardia', 'guardia'],
      ['puesto2', 'kiosk_puerta'],
      ['kiosk.suelto', 'kiosk_puerta']
    ];
    for (const [id, role] of targets) {
      const clear = await clearUser(id, tokenFor('tecnico', 'tecnico_lectores'), {
        username: 'puesto1',
        role: 'guardia'
      });
      assert.equal(
        clear.status,
        403,
        `${id}: status=${clear.status} bloqueo=${isLocked(id, role)} cuerpo=${clear.text}`
      );
      assert.equal(isLocked(id, role), true, `${id}: el bloqueo se borró pese al rechazo`);
      assert.equal(isLocked('puesto1', 'kiosk_puerta'), true, 'no tiene que destrabar el kiosk nombrado en el cuerpo');
    }
    await assertStillLocked('admin', 'admin');
    await assertStillLocked('kiosk.suelto', 'kiosk_puerta');
  });

  it('el supervisor sí destraba a quien puede administrar, y solo a ese usuario', async () => {
    await lockByGuesses('admin');
    const allowed = [
      ['guardia', 'guardia'],
      ['monitoreo', 'monitoreo'],
      ['operador', 'operador'],
      ['kiosk.suelto', 'kiosk_puerta']
    ];
    for (const [id, role] of allowed) {
      await lockByGuesses(id);
      const clear = await clearUser(id === 'guardia' ? 'Guardia' : id, tokenFor('supervisor', 'supervisor'), {
        username: 'admin',
        id: 'admin',
        role: 'admin'
      });
      assert.equal(clear.status, 200, `${id}: ${clear.status} ${clear.text}`);
      await assertUnlocked(id, role);
      assert.equal(humanLocked('admin'), true, `${id}: el cuerpo no puede mover el destrabe al administrador`);
      await assertStillLocked('admin', 'admin');
      await lockByGuesses('admin');
    }
  });

  it('quien solo administra lectores destraba el kiosk vinculado al lector y no otra cuenta', async () => {
    await lockByGuesses('admin');
    for (const [id, role] of [['puesto1', 'kiosk_puerta'], ['kiosk.puerta1', 'kiosk_puerta']]) {
      await lockByGuesses(id);
      const clear = await clearUser(id, tokenFor('tecnico', 'tecnico_lectores'), {
        username: 'admin',
        role: 'admin'
      });
      assert.equal(clear.status, 200, `${id}: ${clear.status} ${clear.text}`);
      await assertUnlocked(id, role);
      assert.equal(humanLocked('admin'), true);
      await assertStillLocked('admin', 'admin');
    }
  });

  it('el administrador destraba su cuenta y el login siguiente es una sesión de administrador', async () => {
    await lockByGuesses('admin');
    await lockByGuesses('guardia');
    const clear = await clearUser('admin', tokenFor('admin', 'admin'), {
      username: 'guardia'
    });
    assert.equal(clear.status, 200, `${clear.status}`);
    assert.equal(humanLocked('admin'), false);
    assert.equal(humanLocked('guardia'), true);
    const session = await login('admin', PLACEHOLDER_PASSWORD);
    assert.equal(session.status, 200);
    assert.equal(session.body?.user?.role, 'admin');
    assert.equal(session.body?.user?.id, 'admin');
    assert.equal(typeof session.body?.token, 'string');
    assert.equal(humanLocked('guardia'), true);
  });

  it('el destrabe del lector limpia solo el kiosk de ese lector', async () => {
    await lockByGuesses('admin');
    await lockByGuesses('kiosk.puerta1');
    await lockByGuesses('puesto1');
    const clear = await srv.request('POST', '/api/admin/lectores/lector-kiosk/clear-login-failures', {
      token: tokenFor('tecnico', 'tecnico_lectores'),
      body: { username: 'admin', id: 'admin' }
    });
    assert.equal(clear.status, 200, `${clear.status} ${clear.text}`);
    await assertUnlocked('kiosk.puerta1', 'kiosk_puerta');
    assert.equal(humanLocked('admin'), true);
    assert.equal(isLocked('puesto1', 'kiosk_puerta'), true);
    await assertStillLocked('admin', 'admin');
  });

  it('sin permiso, o sin sesión, el bloqueo no se toca', async () => {
    await lockByGuesses('admin');
    const anon = await clearUser('admin');
    assert.equal(anon.status, 401, anon.text);
    assert.equal(humanLocked('admin'), true);

    const guardia = await clearUser('admin', tokenFor('guardia', 'guardia'), { username: 'admin' });
    assert.equal(guardia.status, 403, guardia.text);
    assert.equal(humanLocked('admin'), true);
    await assertStillLocked('admin', 'admin');
  });
});
