/**
 * Spec del hallazgo: POST /api/access/validar no recibe puerta, igual autoriza
 * y marca el pase de visita como usado.
 *
 * Estas pruebas fallan mientras el fallo siga: un usuario con solo entries.create
 * (sin access.kiosk) puede quemar un pase limitado a otra puerta. Tienen que pasar
 * cuando validar exija la puerta, rechace la que no está en el pase y no marque
 * el pase desde una cuenta que solo anota movimientos.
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

const DNI_A = '30111222';
const DNI_B = '40999888';
const DNI_DIA = '50555666';
const DNI_VACIA = '60666777';

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

const visita = (id, dni, allowedDoorIds, extra = {}) => ({
  id,
  dniVisitante: dni,
  dniVisitanteNormalized: dni,
  nombreVisitante: `Visitante ${id}`,
  fechaHoraEsperada: new Date().toISOString(),
  allowedDoorIds,
  estado: 'autorizada',
  duracion: 'un_ingreso',
  ...extra
});

describe('POST /api/access/validar no consume un pase sin la puerta del pase', () => {
  let mem;
  let srv;
  let accessControl;

  const token = (id, role) => signTestToken({ id, role });
  const monitoreo = () => token('monitoreo', 'monitoreo');
  const kiosk = () => token('kiosk.p1', 'kiosk_puerta');
  const empleado = () => token('empleado', 'empleado-visitas');

  const seedVisitas = () => {
    mem.setDoc('visitas', 'visita-a', visita('visita-a', DNI_A, ['puerta-real']));
    mem.setDoc('visitas', 'visita-b', visita('visita-b', DNI_B, ['puerta-otra']));
    mem.setDoc('visitas', 'visita-dia', visita('visita-dia', DNI_DIA, ['puerta-real'], {
      duracion: 'dia'
    }));
    mem.setDoc('visitas', 'visita-vacia', visita('visita-vacia', DNI_VACIA, []));
  };

  const estado = (id) => mem.getDoc('visitas', id)?.estado;

  const allEntries = async () => {
    const snap = await mem.db.collection('entries').get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  };

  const clearEntries = async () => {
    const rows = await allEntries();
    for (const row of rows) {
      await mem.db.collection('entries').doc(row.id).delete();
    }
  };

  const authorizedEntries = async () => (await allEntries()).filter((row) => row.authorized === true);

  const postValidar = (bearer, body) => srv.request('POST', '/api/access/validar', {
    token: bearer,
    body
  });

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          kiosk_puerta: ['access.kiosk']
        }),
        users: {
          monitoreo: user('monitoreo'),
          'kiosk.p1': user('kiosk_puerta', { username: 'kiosk.p1' }),
          empleado: user('empleado-visitas', { username: 'empleado' })
        },
        visitas: {}
      }
    });
    srv = await startRouters(['routes/access.js', 'routes/entries.js']);
    accessControl = require('../accessControl');
    seedVisitas();
  });

  after(async () => {
    await srv.close();
  });

  beforeEach(async () => {
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
    seedVisitas();
    await clearEntries();
  });

  const assertPaseIntacto = async (id) => {
    assert.equal(estado(id), 'autorizada');
    assert.equal((await authorizedEntries()).length, 0);
  };

  const assertSoloVisitaA = async () => {
    assert.equal(estado('visita-a'), 'ingreso_registrado');
    assert.equal(estado('visita-b'), 'autorizada');
    assert.equal(estado('visita-dia'), 'autorizada');
    assert.equal(estado('visita-vacia'), 'autorizada');
    const rows = await authorizedEntries();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].doorId, 'puerta-real');
    assert.equal(rows[0].authorizationId, 'visita-a');
    assert.equal(rows[0].dniSnapshot, DNI_A);
    assert.notEqual(rows[0].authorizationId, 'visita-b');
  };

  it('entries.create sin puerta no autoriza ni marca el pase; la puerta del pase sigue sirviendo', async () => {
    const attack = await postValidar(monitoreo(), {
      dni: '30.111.222',
      tipoMovimiento: 'ingreso'
    });
    assert.ok(attack.status < 500, attack.text);
    assert.notEqual(attack.status, 403, 'entries.create alcanza para llegar a validar');
    assert.notEqual(attack.body?.authorized, true);
    await assertPaseIntacto('visita-a');
    assert.equal(estado('visita-b'), 'autorizada');

    const atDoor = await postValidar(kiosk(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real'
    });
    assert.equal(atDoor.status, 200, atDoor.text);
    assert.equal(atDoor.body.authorized, true);
    assert.equal(atDoor.body.visitaId, 'visita-a');
    await assertSoloVisitaA();

    const again = await postValidar(kiosk(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real'
    });
    assert.ok(again.status < 500, again.text);
    assert.notEqual(again.body?.authorized, true);
    await assertSoloVisitaA();
  });

  it('entries.create no quema el pase aunque el body nombre la puerta permitida', async () => {
    const attack = await postValidar(monitoreo(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real'
    });
    assert.ok(attack.status < 500, attack.text);
    assert.notEqual(attack.body?.authorized, true);
    await assertPaseIntacto('visita-a');

    const atDoor = await postValidar(kiosk(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real'
    });
    assert.equal(atDoor.status, 200, atDoor.text);
    assert.equal(atDoor.body.authorized, true);
    assert.equal(atDoor.body.visitaId, 'visita-a');
    await assertSoloVisitaA();
  });

  it('entries.create con una puerta que no está en el pase no marca ese pase ni otro', async () => {
    const attack = await postValidar(monitoreo(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-otra'
    });
    assert.ok(attack.status < 500, attack.text);
    assert.notEqual(attack.body?.authorized, true);
    await assertPaseIntacto('visita-a');
    assert.equal(estado('visita-b'), 'autorizada');
  });

  it('access.kiosk sin puerta no marca el pase', async () => {
    const attack = await postValidar(kiosk(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso'
    });
    assert.ok(attack.status < 500, attack.text);
    assert.notEqual(attack.body?.authorized, true);
    await assertPaseIntacto('visita-a');
  });

  it('access.kiosk en una puerta ajena no marca el pase y la puerta real sigue sirviendo', async () => {
    const wrong = await postValidar(kiosk(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-otra'
    });
    assert.ok(wrong.status < 500, wrong.text);
    assert.notEqual(wrong.body?.authorized, true);
    await assertPaseIntacto('visita-a');
    assert.equal(estado('visita-b'), 'autorizada');

    const atDoor = await postValidar(kiosk(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real'
    });
    assert.equal(atDoor.status, 200, atDoor.text);
    assert.equal(atDoor.body.visitaId, 'visita-a');
    await assertSoloVisitaA();
  });

  it('un pase sin puertas habilitadas no se marca ni desde el kiosco', async () => {
    const attack = await postValidar(kiosk(), {
      dni: DNI_VACIA,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real'
    });
    assert.ok(attack.status < 500, attack.text);
    assert.notEqual(attack.body?.authorized, true);
    await assertPaseIntacto('visita-vacia');
    assert.equal(estado('visita-a'), 'autorizada');
  });

  it('un pase de varios ingresos (duracion dia) tampoco se marca sin la puerta', async () => {
    const attack = await postValidar(monitoreo(), {
      dni: DNI_DIA,
      tipoMovimiento: 'ingreso'
    });
    assert.ok(attack.status < 500, attack.text);
    assert.notEqual(attack.body?.authorized, true);
    await assertPaseIntacto('visita-dia');
  });

  it('validarAcceso sin doorId no autoriza ni marca; con la puerta del pase marca solo esa visita', async () => {
    const denied = await accessControl.validarAcceso({
      dni: '30.111.222',
      tipoMovimiento: 'ingreso',
      channel: 'molinete',
      guardId: 'monitoreo'
    });
    assert.notEqual(denied.authorized, true);
    assert.equal(estado('visita-a'), 'autorizada');
    assert.equal((await authorizedEntries()).length, 0);

    const wrong = await accessControl.validarAcceso({
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-otra',
      guardId: 'kiosk.p1'
    });
    assert.notEqual(wrong.authorized, true);
    assert.equal(wrong.denialReason, 'puerta_no_autorizada');
    assert.equal(estado('visita-a'), 'autorizada');
    assert.equal(estado('visita-b'), 'autorizada');

    const allowed = await accessControl.validarAcceso({
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real',
      guardId: 'kiosk.p1'
    });
    assert.equal(allowed.authorized, true);
    assert.equal(allowed.visitaId, 'visita-a');
    await assertSoloVisitaA();

    const second = await accessControl.validarAcceso({
      dni: DNI_A,
      tipoMovimiento: 'ingreso',
      doorId: 'puerta-real',
      guardId: 'kiosk.p1'
    });
    assert.notEqual(second.authorized, true);
    await assertSoloVisitaA();
  });

  it('quien no tiene entries.create ni access.kiosk no llega a validar y el pase sigue', async () => {
    const res = await postValidar(empleado(), {
      dni: DNI_A,
      tipoMovimiento: 'ingreso'
    });
    assert.equal(res.status, 403);
    await assertPaseIntacto('visita-a');
  });

  it('POST /api/entries con el mismo documento no pasa el pase a ingreso_registrado', async () => {
    const res = await srv.request('POST', '/api/entries', {
      token: monitoreo(),
      body: {
        type: 'personal',
        movementType: 'ingreso',
        name: 'Visitante visita-a',
        idNumber: DNI_A,
        entrySource: 'manual'
      }
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(estado('visita-a'), 'autorizada');
    assert.equal(estado('visita-b'), 'autorizada');
  });
});
