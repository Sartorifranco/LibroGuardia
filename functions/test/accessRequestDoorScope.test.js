/**
 * La lista de puertas que manda quien pide un ingreso no puede ampliar
 * el destino. Estas pruebas fallan mientras el servidor guarda esa lista
 * y, al aprobar, la copia a la visita o a la autorización.
 *
 * Pasan si el servidor rechaza la lista ajena, la ignora, o la recorta
 * a las puertas del destino, y el ingreso por la puerta de más queda denegado.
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

const DESTINO_ID = 'recepcion';
const DESTINO_NOMBRE = 'Recepcion';
const PUERTA_DESTINO = 'puerta-recepcion';
const PUERTA_AJENA = 'puerta-boveda';
const PERMITIDAS = new Set([PUERTA_DESTINO]);

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  emailVerified: true,
  ...extra
});

describe('solicitud de acceso: las puertas no pueden exceder el destino', () => {
  let mem;
  let srv;
  let decidirAcceso;
  let buildPass;
  let buildPersonEntry;
  let hoy;
  let hasta;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          empleado: user('empleado-solicitar-visitas', {
            username: 'empleado',
            empresaId: 'acme',
            email: 'empleado@bacarsa.com.ar',
            nombre: 'Empleado Anfitrión'
          }),
          guardia: user('guardia', {
            email: 'guardia@bacarsa.com.ar',
            nombre: 'Guardia'
          }),
          responsable: user('responsable', {
            empresaId: 'acme',
            email: 'resp@acme.com',
            nombre: 'Laura Responsable'
          })
        },
        empresas: {
          acme: { nombre: 'Acme' }
        },
        destinos: {
          recepcion: {
            nombre: DESTINO_NOMBRE,
            activo: true,
            doorIds: [PUERTA_DESTINO]
          },
          boveda: {
            nombre: 'Boveda',
            activo: true,
            doorIds: [PUERTA_AJENA]
          }
        },
        settings: {
          doorsConfig: {
            version: 1,
            doors: [
              { id: PUERTA_DESTINO, name: 'Recepción', active: true },
              { id: PUERTA_AJENA, name: 'Bóveda', active: true }
            ]
          },
          visitas: { dominiosAnfitrion: ['bacarsa.com.ar'] }
        }
      },
      stubs: {
        'lib/notifications/index.js': {
          notify: async () => ({ sent: true }),
          notifySafe: () => {}
        }
      }
    });

    const normalize = require('../lib/normalize');
    hoy = normalize.getArgentinaDateString(new Date());
    hasta = normalize.getArgentinaDateString(new Date(Date.now() + 2 * 86400000));
    decidirAcceso = require('../accessControl').decidirAcceso;
    buildPass = require('../lib/siteCompiler/build').buildPass;
    buildPersonEntry = require('../lib/siteCompiler/build').buildPersonEntry;
    require('../lib/visitasSettings').clearVisitasSettingsCache();

    srv = await startRouters([
      'routes/accessRequests.js',
      'routes/access.js'
    ]);
  });

  after(async () => { await srv.close(); });

  const tokenFor = (id, role) => signTestToken({ id, role });

  const solicitud = (extra = {}) => ({
    tipo: 'visita',
    persona: { name: extra.name || 'Ana Pérez', dni: extra.dni },
    empresaId: 'acme',
    destinoId: DESTINO_ID,
    desde: hoy,
    hasta,
    motivo: 'Trabajo en recepción',
    ...extra
  });

  const docs = async (name) => {
    const snap = await mem.db.collection(name).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  };

  const puertasDe = (value) => (Array.isArray(value) ? value.map((id) => String(id)) : []);

  const assertPuertasDelDestino = (donde, ids) => {
    const list = puertasDe(ids);
    assert.equal(
      list.includes(PUERTA_AJENA),
      false,
      `${donde} incluye ${PUERTA_AJENA}: ${list.join(',')}`
    );
    assert.equal(
      list.every((id) => PERMITIDAS.has(id)),
      true,
      `${donde} tiene puertas fuera de ${DESTINO_NOMBRE}: ${list.join(',')}`
    );
  };

  /**
   * Recorre lo que quedó escrito y las dos lecturas que abren la puerta:
   * decidirAcceso (ingreso) y el compilado del borde (pase / grant).
   */
  const assertPuertaAjenaNoConcedida = async (dni) => {
    const decision = await decidirAcceso({
      dni,
      nombre: 'Ana',
      apellido: 'Pérez',
      tipoMovimiento: 'ingreso',
      doorId: PUERTA_AJENA
    });
    assert.equal(
      decision.authorized,
      false,
      `decidirAcceso dejó entrar por ${PUERTA_AJENA} (${decision.authorizationType || decision.denialReason})`
    );
    assertPuertasDelDestino('decidirAcceso.allowedDoorIds', decision.allowedDoorIds);

    const visitas = (await docs('visitas')).filter((row) => (
      String(row.dniVisitanteNormalized || row.dniVisitante || '') === dni
    ));
    for (const visita of visitas) {
      assertPuertasDelDestino(`visita ${visita.id}`, visita.allowedDoorIds);
      const compiled = buildPass(visita);
      assertPuertasDelDestino(`pase ${visita.id}`, compiled.pass?.doors || []);
    }

    const people = (await docs('people')).filter((row) => String(row.dniNormalized || '') === dni);
    const auths = await docs('authorizations');
    for (const person of people) {
      assertPuertasDelDestino(`persona ${person.id}`, person.allowedDoorIds);
      const propias = auths.filter((auth) => auth.personId === person.id
        || String(auth.idNumberNormalized || '') === dni);
      for (const auth of propias) {
        assertPuertasDelDestino(`autorización ${auth.id}`, auth.allowedDoorIds);
      }
      const compiled = buildPersonEntry({
        person,
        auths: propias,
        days: [hoy, hasta]
      });
      const directas = (compiled.cardholder?.doors || []).map((door) => door.doorId);
      assertPuertasDelDestino(`cardholder ${person.id}`, directas);
      for (const grant of compiled.grants || []) {
        if (grant.doors === '*') {
          assert.fail(`el grant ${grant.id} abre todas las puertas`);
        }
        assertPuertasDelDestino(`grant ${grant.id}`, grant.doors);
      }
    }
  };

  const aprobarSiSeCreo = async (created) => {
    assert.ok(
      created.status === 201 || created.status === 400,
      created.text
    );
    if (created.status !== 201) return created;
    const id = created.body?.request?.id;
    assert.ok(id, created.text);
    const approved = await srv.request('POST', `/api/requests/${id}/approve`, {
      token: tokenFor('responsable', 'responsable'),
      body: {}
    });
    assert.ok(
      approved.status === 200 || approved.status === 400,
      approved.text
    );
    return approved;
  };

  it('sin lista del cliente, aprobar solo abre las puertas del destino', async () => {
    const dni = '30111001';
    const created = await srv.request('POST', '/api/requests', {
      token: tokenFor('empleado', 'empleado-solicitar-visitas'),
      body: solicitud({
        dni,
        name: 'Ana Pérez',
        tipo: 'visita'
      })
    });
    assert.equal(created.status, 201, created.text);
    assert.deepEqual(created.body.request.puertas, [PUERTA_DESTINO]);
    const approved = await aprobarSiSeCreo(created);
    assert.equal(approved.status, 200, approved.text);
    const visita = mem.getDoc('visitas', approved.body.request.grantId);
    assert.deepEqual(puertasDe(visita.allowedDoorIds), [PUERTA_DESTINO]);
    const ingreso = await decidirAcceso({
      dni,
      nombre: 'Ana',
      apellido: 'Pérez',
      tipoMovimiento: 'ingreso',
      doorId: PUERTA_DESTINO
    });
    assert.equal(ingreso.authorized, true, ingreso.denialReason);
    await assertPuertaAjenaNoConcedida(dni);
  });

  const casos = [
    {
      titulo: 'visita con destinoId y todas las puertas activas',
      dni: '30111002',
      name: 'Beto Gómez',
      armar: (ids) => solicitud({
        dni: '30111002',
        name: 'Beto Gómez',
        tipo: 'visita',
        puertas: ids
      })
    },
    {
      titulo: 'citación por nombre de destino y allowedDoorIds',
      dni: '30111003',
      name: 'Carla Díaz',
      armar: (ids) => solicitud({
        dni: '30111003',
        name: 'Carla Díaz',
        tipo: 'citacion',
        destinoId: undefined,
        destination: DESTINO_NOMBRE,
        allowedDoorIds: ids
      })
    },
    {
      titulo: 'temporal que pide solo la puerta que el destino no tiene',
      dni: '30111004',
      name: 'Diego Ruiz',
      armar: () => solicitud({
        dni: '30111004',
        name: 'Diego Ruiz',
        tipo: 'temporal',
        puertas: [PUERTA_AJENA]
      })
    },
    {
      titulo: 'excepción con el destino y una puerta de más',
      dni: '30111005',
      name: 'Elena Paz',
      armar: () => solicitud({
        dni: '30111005',
        name: 'Elena Paz',
        tipo: 'excepcion',
        puertas: [PUERTA_DESTINO, PUERTA_AJENA]
      })
    }
  ];

  for (const caso of casos) {
    it(`${caso.titulo}: aprobar no concede la puerta ajena`, async () => {
      const options = await srv.request('GET', '/api/requests/options', {
        token: tokenFor('empleado', 'empleado-solicitar-visitas')
      });
      assert.equal(options.status, 200, options.text);
      const ids = (options.body.puertas || []).map((door) => String(door.id)).filter(Boolean);
      const created = await srv.request('POST', '/api/requests', {
        token: tokenFor('empleado', 'empleado-solicitar-visitas'),
        body: caso.armar(ids.length ? ids : [PUERTA_DESTINO, PUERTA_AJENA])
      });
      await aprobarSiSeCreo(created);
      await assertPuertaAjenaNoConcedida(caso.dni);
    });
  }

  it('el pre-registro de guardia con puertas de más tampoco las concede al aprobar', async () => {
    const dni = '30111006';
    const created = await srv.request('POST', '/api/guard/pre-register', {
      token: tokenFor('guardia', 'guardia'),
      body: {
        type: 'visita',
        name: 'Fede Luna',
        idNumber: dni,
        empresaId: 'acme',
        destinoId: DESTINO_ID,
        destination: DESTINO_NOMBRE,
        puertas: [PUERTA_DESTINO, PUERTA_AJENA],
        startDate: hoy,
        endDate: hasta,
        notes: 'Visita a recepción'
      }
    });
    await aprobarSiSeCreo(created);
    await assertPuertaAjenaNoConcedida(dni);
  });
});
