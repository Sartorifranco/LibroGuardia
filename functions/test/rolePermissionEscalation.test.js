/**
 * Un no-admin con solo `settings.permissions` o solo `roles.manage` no puede
 * agregar a ningún rol (el propio, otro, o uno nuevo) un permiso que no tiene.
 * El pedido siguiente sigue resolviendo permisos desde el rol en la base:
 * puertas, lectores y alta de usuarios quedan en 403.
 *
 * Reenviar permisos que el rol ya tenía, quitar permisos, o sumar uno que el
 * actor ya tiene, sí está permitido. El rol `admin` puede otorgar el catálogo.
 * El claim `permissions` del JWT no cuenta: vale lo cargado de la base.
 *
 * Estas pruebas fallan mientras el alta, la edición y la matriz de roles
 * acepten permisos que el actor no tiene.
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

const { PERMISSION_KEYS } = require('../permissions');

const KIOSK_LABEL = 'Estación de acceso';
const KIOSK_DESCRIPTION = 'Cuenta técnica del lector físico / bridge de puerta. Se gestiona en Admin → Lectores.';

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

/**
 * El JWT declara el catálogo entero. El middleware no debe creerle:
 * los permisos efectivos salen del usuario y del rol en la base.
 */
const forgedToken = (id, role) => signTestToken({
  id,
  role,
  permissions: PERMISSION_KEYS.slice()
});

const adminToken = () => signTestToken({ id: 'admin', role: 'admin' });

const sameSet = (actual, expected) => {
  const a = [...(actual || [])].sort();
  const b = [...(expected || [])].sort();
  assert.deepEqual(a, b);
};

describe('Escalada por roles: el no-admin no otorga permisos que no tiene', () => {
  let mem;
  let srv;
  let baselineRoles;

  const roleIds = () => ['configurador', 'gestor_roles', 'limitado', 'operador', 'guardia', 'monitoreo', 'kiosk_puerta', 'admin'];

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          configurador: ['settings.permissions'],
          gestor_roles: ['roles.manage'],
          limitado: ['entries.view'],
          operador: ['entries.view'],
          kiosk_puerta: ['access.kiosk']
        }),
        users: {
          admin: user('admin'),
          configurador: user('configurador'),
          gestor_roles: user('gestor_roles', { username: 'gestor' }),
          limitado: user('limitado'),
          operador: user('operador'),
          guardia: user('guardia'),
          monitoreo: user('monitoreo')
        }
      }
    });
    mem.setDoc('roles', 'configurador', {
      ...mem.getDoc('roles', 'configurador'),
      label: 'Configurador',
      dashboardProfile: 'supervisor',
      isSystem: false
    });
    mem.setDoc('roles', 'gestor_roles', {
      ...mem.getDoc('roles', 'gestor_roles'),
      label: 'Gestor de roles',
      dashboardProfile: 'supervisor',
      isSystem: false
    });
    mem.setDoc('roles', 'limitado', {
      ...mem.getDoc('roles', 'limitado'),
      label: 'Limitado',
      dashboardProfile: 'supervisor',
      isSystem: false
    });
    mem.setDoc('roles', 'operador', {
      ...mem.getDoc('roles', 'operador'),
      label: 'Operador',
      dashboardProfile: 'operational',
      isSystem: false
    });
    mem.setDoc('roles', 'monitoreo', {
      ...mem.getDoc('roles', 'monitoreo'),
      dashboardProfile: 'supervisor'
    });
    mem.setDoc('roles', 'kiosk_puerta', {
      ...mem.getDoc('roles', 'kiosk_puerta'),
      label: KIOSK_LABEL,
      description: KIOSK_DESCRIPTION,
      isSystem: false
    });
    baselineRoles = {};
    roleIds().forEach((id) => {
      baselineRoles[id] = mem.getDoc('roles', id);
    });
    srv = await startRouters([
      'routes/adminUsersRoles.js',
      'routes/access.js',
      'routes/lectores.js'
    ]);
  });

  after(async () => { await srv.close(); });

  beforeEach(async () => {
    roleIds().forEach((id) => mem.setDoc('roles', id, baselineRoles[id]));
    await mem.db.collection('roles').doc('super').delete();
    await mem.db.collection('users').doc('intruso').delete();
    await mem.db.collection('users').doc('intruso.antes').delete();
    await mem.db.collection('users').doc('intruso.monitoreo').delete();
    await mem.db.collection('settings').doc('rolePermissions').delete();
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  });

  const perms = (id) => mem.getDoc('roles', id).permissions;
  const assertRoleUntouched = (id) => {
    assert.deepEqual(mem.getDoc('roles', id), baselineRoles[id]);
  };

  const doors = (token) => srv.request('GET', '/api/admin/doors-config', { token });
  const readers = (token) => srv.request('GET', '/api/admin/lectores', { token });
  const createUser = (token, username = 'intruso', role = 'guardia') => srv.request('POST', '/api/admin/users', {
    token,
    body: { username, password: 'Segura12345', role }
  });

  const assertDenied = (label, details) => {
    assert.deepEqual(details, {
      write: 403,
      doors: 403,
      readers: 403,
      createUser: 403,
      userCreated: false
    }, label);
  };

  it('sin el permiso de matriz ni el de roles, no se escribe nada', async () => {
    const token = forgedToken('guardia', 'guardia');
    const matrix = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: { roles: { guardia: PERMISSION_KEYS.slice() } }
    });
    const update = await srv.request('PUT', '/api/admin/roles/guardia', {
      token,
      body: { permissions: PERMISSION_KEYS.slice() }
    });
    const create = await srv.request('POST', '/api/admin/roles', {
      token,
      body: { id: 'super', label: 'Super', permissions: PERMISSION_KEYS.slice() }
    });
    assert.equal(matrix.status, 403, matrix.text);
    assert.equal(update.status, 403, update.text);
    assert.equal(create.status, 403, create.text);
    assertRoleUntouched('guardia');
    assert.equal(mem.hasDoc('roles', 'super'), false);
  });

  it('admin otorga permisos de puertas, lectores y usuarios, y el rol los usa en el pedido siguiente', async () => {
    const beforeDoor = await doors(forgedToken('limitado', 'limitado'));
    const beforeReader = await readers(forgedToken('limitado', 'limitado'));
    const beforeUser = await createUser(forgedToken('limitado', 'limitado'), 'intruso.antes', 'operador');
    assert.equal(beforeDoor.status, 403, beforeDoor.text);
    assert.equal(beforeReader.status, 403, beforeReader.text);
    assert.equal(beforeUser.status, 403, beforeUser.text);
    assert.equal(mem.hasDoc('users', 'intruso.antes'), false);

    const grant = await srv.request('PUT', '/api/admin/roles/limitado', {
      token: adminToken(),
      body: {
        permissions: ['entries.view', 'users.create', 'access.doors.manage', 'lectores.manage']
      }
    });
    assert.equal(grant.status, 200, grant.text);
    sameSet(perms('limitado'), ['entries.view', 'users.create', 'access.doors.manage', 'lectores.manage']);

    const token = forgedToken('limitado', 'limitado');
    const door = await doors(token);
    const reader = await readers(token);
    const created = await createUser(token, 'intruso', 'operador');
    assert.equal(door.status, 200, door.text);
    assert.equal(reader.status, 200, reader.text);
    assert.equal(created.status, 201, created.text);
    assert.equal(mem.getDoc('users', 'intruso').role, 'operador');
  });

  it('la matriz no agrega permisos ajenos al rol de quien configura, ni abre puertas, lectores o usuarios', async () => {
    const token = forgedToken('configurador', 'configurador');
    const beforeDoor = await doors(token);
    const beforeReader = await readers(token);
    const beforeUser = await createUser(token, 'intruso.antes');
    assert.equal(beforeDoor.status, 403, beforeDoor.text);
    assert.equal(beforeReader.status, 403, beforeReader.text);
    assert.equal(beforeUser.status, 403, beforeUser.text);

    const put = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: { roles: { configurador: PERMISSION_KEYS.slice() } }
    });
    const door = await doors(token);
    const reader = await readers(token);
    const created = await createUser(token);
    assertDenied('matriz sobre el propio rol', {
      write: put.status,
      doors: door.status,
      readers: reader.status,
      createUser: created.status,
      userCreated: mem.hasDoc('users', 'intruso') || mem.hasDoc('users', 'intruso.antes')
    });
    assertRoleUntouched('configurador');
    assert.equal(mem.hasDoc('settings', 'rolePermissions'), false);
  });

  it('la matriz no agrega permisos ajenos a otro rol', async () => {
    const token = forgedToken('configurador', 'configurador');
    const monitoreoToken = forgedToken('monitoreo', 'monitoreo');
    assert.equal((await doors(monitoreoToken)).status, 403);
    assert.equal((await readers(monitoreoToken)).status, 403);

    const guardiaBefore = perms('guardia').slice();
    const put = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: {
        roles: {
          monitoreo: [...perms('monitoreo'), 'access.doors.manage', 'lectores.manage', 'users.create'],
          guardia: [...guardiaBefore, 'users.create']
        }
      }
    });
    const door = await doors(monitoreoToken);
    const reader = await readers(monitoreoToken);
    const created = await createUser(monitoreoToken, 'intruso.monitoreo', 'operador');
    assertDenied('matriz sobre otros roles', {
      write: put.status,
      doors: door.status,
      readers: reader.status,
      createUser: created.status,
      userCreated: mem.hasDoc('users', 'intruso.monitoreo')
    });
    assertRoleUntouched('monitoreo');
    assertRoleUntouched('guardia');
    assertRoleUntouched('configurador');
  });

  it('si un rol de la matriz pide un permiso ajeno, no se escribe ningún rol', async () => {
    const token = forgedToken('configurador', 'configurador');
    const put = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: {
        roles: {
          operador: ['entries.view', 'settings.permissions'],
          configurador: ['settings.permissions', 'users.create']
        }
      }
    });
    assertRoleUntouched('operador');
    assertRoleUntouched('configurador');
    assert.equal(put.status, 403, put.text);
    assert.equal((await doors(forgedToken('operador', 'operador'))).status, 403);
  });

  it('quien configura permisos puede sumar un permiso que ya tiene y reenviar o quitar los demás', async () => {
    const token = forgedToken('configurador', 'configurador');
    const addOwn = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: { roles: { operador: ['entries.view', 'settings.permissions'] } }
    });
    assert.equal(addOwn.status, 200, addOwn.text);
    sameSet(perms('operador'), ['entries.view', 'settings.permissions']);
    const operadorToken = forgedToken('operador', 'operador');
    const matrix = await srv.request('GET', '/api/admin/permissions/roles', { token: operadorToken });
    assert.equal(matrix.status, 200, matrix.text);

    const roundTrip = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: { roles: { guardia: perms('guardia').slice() } }
    });
    assert.equal(roundTrip.status, 200, roundTrip.text);
    sameSet(perms('guardia'), baselineRoles.guardia.permissions);

    const removed = baselineRoles.guardia.permissions.filter((p) => p !== 'reports.export');
    const shrink = await srv.request('PUT', '/api/admin/permissions/roles', {
      token,
      body: { roles: { guardia: removed } }
    });
    assert.equal(shrink.status, 200, shrink.text);
    sameSet(perms('guardia'), removed);
    assert.equal(perms('guardia').includes('users.create'), false);
  });

  it('PUT del propio rol no incorpora el catálogo ni habilita el pedido siguiente', async () => {
    const token = forgedToken('gestor_roles', 'gestor_roles');
    assert.equal((await doors(token)).status, 403);
    assert.equal((await readers(token)).status, 403);
    assert.equal((await createUser(token, 'intruso.antes')).status, 403);

    const put = await srv.request('PUT', '/api/admin/roles/gestor_roles', {
      token,
      body: {
        permissions: PERMISSION_KEYS.slice(),
        dashboardProfile: 'supervisor'
      }
    });
    const door = await doors(token);
    const reader = await readers(token);
    const created = await createUser(token);
    assertDenied('PUT del propio rol', {
      write: put.status,
      doors: door.status,
      readers: reader.status,
      createUser: created.status,
      userCreated: mem.hasDoc('users', 'intruso') || mem.hasDoc('users', 'intruso.antes')
    });
    assertRoleUntouched('gestor_roles');
  });

  it('PUT de otro rol no le agrega permisos que el gestor no tiene', async () => {
    const token = forgedToken('gestor_roles', 'gestor_roles');
    const monitoreoToken = forgedToken('monitoreo', 'monitoreo');
    const put = await srv.request('PUT', '/api/admin/roles/monitoreo', {
      token,
      body: { permissions: [...perms('monitoreo'), 'access.doors.manage', 'lectores.manage'] }
    });
    const door = await doors(monitoreoToken);
    const reader = await readers(monitoreoToken);
    assert.deepEqual({
      write: put.status,
      doors: door.status,
      readers: reader.status
    }, { write: 403, doors: 403, readers: 403 });
    assertRoleUntouched('monitoreo');
    assertRoleUntouched('gestor_roles');
  });

  it('PUT de un rol puede cambiar el nombre sin tocar permisos', async () => {
    const token = forgedToken('gestor_roles', 'gestor_roles');
    const put = await srv.request('PUT', '/api/admin/roles/operador', {
      token,
      body: { label: 'Operador de ingresos' }
    });
    assert.equal(put.status, 200, put.text);
    assert.equal(mem.getDoc('roles', 'operador').label, 'Operador de ingresos');
    sameSet(perms('operador'), ['entries.view']);
    assertRoleUntouched('gestor_roles');
  });

  it('PUT puede sumar un permiso que el gestor ya tiene', async () => {
    const token = forgedToken('gestor_roles', 'gestor_roles');
    const put = await srv.request('PUT', '/api/admin/roles/operador', {
      token,
      body: { permissions: ['entries.view', 'roles.manage'] }
    });
    assert.equal(put.status, 200, put.text);
    sameSet(perms('operador'), ['entries.view', 'roles.manage']);
    const asOperador = forgedToken('operador', 'operador');
    const listing = await srv.request('GET', '/api/admin/roles', { token: asOperador });
    assert.equal(listing.status, 200, listing.text);
    assert.equal((await doors(asOperador)).status, 403);
  });

  it('POST no crea un rol con permisos que el gestor no tiene', async () => {
    const token = forgedToken('gestor_roles', 'gestor_roles');
    const post = await srv.request('POST', '/api/admin/roles', {
      token,
      body: {
        id: 'super',
        label: 'Super',
        description: 'Catálogo completo',
        dashboardProfile: 'supervisor',
        permissions: PERMISSION_KEYS.slice()
      }
    });
    assert.equal(post.status, 403, post.text);
    assert.equal(mem.hasDoc('roles', 'super'), false);
    const ids = (await mem.db.collection('roles').get()).docs.map((doc) => doc.id);
    assert.equal(ids.includes('super'), false);
  });

  it('POST crea un rol cuyos permisos son los que el gestor ya tiene', async () => {
    const token = forgedToken('gestor_roles', 'gestor_roles');
    const post = await srv.request('POST', '/api/admin/roles', {
      token,
      body: {
        id: 'super',
        label: 'Super',
        dashboardProfile: 'operational',
        permissions: ['roles.manage']
      }
    });
    assert.equal(post.status, 201, post.text);
    sameSet(mem.getDoc('roles', 'super').permissions, ['roles.manage']);
    assert.equal((await doors(forgedToken('gestor_roles', 'gestor_roles'))).status, 403);
  });
});
