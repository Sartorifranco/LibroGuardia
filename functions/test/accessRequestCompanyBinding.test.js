/**
 * La empresa de una solicitud tiene que ser la del perfil de quien pide,
 * salvo guardia, admin o quien aprueba todas. Si el cuerpo trae otra empresa,
 * el responsable de esa empresa no puede verla ni aprobarla, y aprobar no
 * puede crear la visita ni la autorización temporal que publica el compilador.
 *
 * Estos tests fallan mientras el cuerpo mande la empresa que se guarda.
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

const notes = [];

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

const tokenFor = (id, role) => signTestToken({ id, role });

const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

const pedido = (extra = {}) => ({
  tipo: 'temporal',
  persona: { name: 'Nuria Costa', dni: '30111001' },
  destinoId: 'planta',
  desde: isoDay(0),
  hasta: isoDay(2),
  motivo: 'Trabajo en planta',
  ...extra
});

const idsOf = async (name) => {
  const { db } = require('../firestore');
  const snap = await db.collection(name).get();
  return new Set(snap.docs.map((doc) => doc.id));
};

const addedIds = (before, after) => [...after].filter((id) => !before.has(id));

describe('la empresa de la solicitud sale del perfil', () => {
  let mem;
  let srv;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    notes.length = 0;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        users: {
          empleado: user('empleado-solicitar-visitas', {
            username: 'ana@acme.com',
            empresaId: 'acme',
            email: 'ana@acme.com',
            emailVerified: false,
            nombre: 'Ana Empleada'
          }),
          anfitrion: user('empleado-solicitar-visitas', {
            username: 'ana@bacarsa.com.ar',
            empresaId: 'acme',
            email: 'ana@bacarsa.com.ar',
            emailVerified: true,
            nombre: 'Ana Anfitriona'
          }),
          responsableAcme: user('responsable', {
            username: 'responsableAcme',
            empresaId: 'acme',
            email: 'resp@acme.com',
            nombre: 'Laura Responsable'
          }),
          responsableOtra: user('responsable', {
            username: 'responsableOtra',
            empresaId: 'otra',
            email: 'otro@otra.com',
            nombre: 'Omar Otra'
          }),
          guardia: user('guardia', {
            empresaId: 'acme',
            email: 'guardia@planta.com',
            nombre: 'Guardia'
          }),
          jefe: user('supervisor', {
            empresaId: 'acme',
            email: 'jefe@planta.com',
            nombre: 'Jefe'
          }),
          admin: user('admin', {
            empresaId: 'acme',
            email: 'admin@planta.com',
            nombre: 'Admin'
          }),
          empleadoEntrada: user('empleado-solicitar-visitas', {
            username: 'empleadoEntrada',
            empresaId: 'acme',
            email: 'entrada@acme.com',
            nombre: 'Empleado Entrada',
            permissions: ['entries.create', 'access.exceptional_entry']
          })
        },
        empresas: {
          acme: { nombre: 'Acme', activa: true },
          otra: { nombre: 'Otra', activa: true }
        },
        destinos: {
          planta: { nombre: 'Planta', activo: true, doorIds: ['p1', 'p2'] }
        }
      },
      stubs: {
        'lib/notifications/index.js': {
          notify: async (type, payload) => {
            notes.push({ type, payload });
            return { sent: true };
          },
          notifySafe: (type, payload) => {
            notes.push({ type, payload });
          }
        }
      }
    });
    srv = await startRouters([
      'routes/accessRequests.js',
      'routes/access.js',
      'routes/entries.js'
    ]);
  });

  after(async () => { await srv.close(); });

  beforeEach(() => { notes.length = 0; });

  const crear = (tokenId, role, body) => srv.request('POST', '/api/requests', {
    token: tokenFor(tokenId, role),
    body
  });

  const aprobar = (tokenId, role, id) => srv.request('POST', `/api/requests/${id}/approve`, {
    token: tokenFor(tokenId, role),
    body: {}
  });

  const verPendientes = (tokenId, role) => srv.request('GET', '/api/requests?estado=pendiente', {
    token: tokenFor(tokenId, role)
  });

  const assertQuedoEnAcme = (created) => {
    assert.equal(created.status, 201, created.text);
    const request = created.body.request;
    assert.equal(request.empresaId, 'acme');
    assert.equal(request.persona.empresaId, 'acme');
    assert.equal(request.empresaNombre, 'Acme');
    const stored = mem.getDoc('accessRequests', request.id);
    assert.equal(stored.empresaId, 'acme');
    assert.equal(stored.persona.empresaId, 'acme');
    assert.equal(stored.empresaNombre, 'Acme');
    assert.equal(
      notes.some((n) => n.type === 'access_request' && (n.payload.extraRecipients || []).includes('resp@acme.com')),
      true
    );
    assert.equal(
      notes.some((n) => (n.payload.extraRecipients || []).includes('otro@otra.com')),
      false
    );
    return request;
  };

  const assertAjenaNoDecide = async (id) => {
    const lista = await verPendientes('responsableOtra', 'responsable');
    assert.equal(lista.status, 200, lista.text);
    assert.equal(lista.body.requests.some((row) => row.id === id), false);
    const authBefore = await idsOf('authorizations');
    const visitasBefore = await idsOf('visitas');
    const dirtyBefore = mem.getDoc('sites/principal/compiled', '_dirty');
    const denied = await aprobar('responsableOtra', 'responsable', id);
    assert.equal(denied.status, 403, denied.text);
    assert.deepEqual(addedIds(authBefore, await idsOf('authorizations')), []);
    assert.deepEqual(addedIds(visitasBefore, await idsOf('visitas')), []);
    assert.deepEqual(mem.getDoc('sites/principal/compiled', '_dirty'), dirtyBefore);
    const propia = await verPendientes('responsableAcme', 'responsable');
    assert.equal(propia.status, 200, propia.text);
    assert.equal(propia.body.requests.some((row) => row.id === id), true);
  };

  it('el empleado ve los id de todas las empresas y el cuerpo no cambia la suya', async () => {
    const options = await srv.request('GET', '/api/requests/options', {
      token: tokenFor('empleado', 'empleado-solicitar-visitas')
    });
    assert.equal(options.status, 200, options.text);
    const otra = (options.body.empresas || []).find((row) => row.id === 'otra');
    assert.ok(otra);
    const created = await crear('empleado', 'empleado-solicitar-visitas', pedido({
      persona: { name: 'Nuria Costa', dni: '30111001' },
      empresaId: otra.id
    }));
    const request = assertQuedoEnAcme(created);
    await assertAjenaNoDecide(request.id);
    const propia = await aprobar('empleado', 'empleado-solicitar-visitas', request.id);
    assert.equal(propia.status, 403, propia.text);
  });

  it('el nombre de empresa del cuerpo tampoco mueve la solicitud', async () => {
    const created = await crear('empleado', 'empleado-solicitar-visitas', pedido({
      persona: { name: 'Olga Paz', dni: '30111002' },
      company: 'Otra',
      companyName: 'Otra',
      empresaNombre: 'Otra'
    }));
    const request = assertQuedoEnAcme(created);
    await assertAjenaNoDecide(request.id);
  });

  it('persona.empresaId del cuerpo tampoco mueve la solicitud', async () => {
    const created = await crear('empleado', 'empleado-solicitar-visitas', pedido({
      persona: { name: 'Iris León', dni: '30111003', empresaId: 'otra' },
      empresaId: 'otra'
    }));
    const request = assertQuedoEnAcme(created);
    await assertAjenaNoDecide(request.id);
  });

  it('una visita del anfitrión queda en su empresa y el ajeno no la autoriza', async () => {
    const created = await crear('anfitrion', 'empleado-solicitar-visitas', pedido({
      tipo: 'visita',
      persona: { name: 'Vera Díaz', dni: '30111004' },
      empresaId: 'otra',
      company: 'Otra'
    }));
    const request = assertQuedoEnAcme(created);
    await assertAjenaNoDecide(request.id);
  });

  it('una citación del empleado queda en su empresa', async () => {
    const created = await crear('empleado', 'empleado-solicitar-visitas', pedido({
      tipo: 'citacion',
      persona: { name: 'Ciro Díaz', dni: '30111005' },
      empresaId: 'otra'
    }));
    assertQuedoEnAcme(created);
  });

  it('el responsable de su empresa no carga la solicitud en otra', async () => {
    const created = await crear('responsableAcme', 'responsable', pedido({
      persona: { name: 'Rita Sol', dni: '30111006' },
      empresaId: 'otra',
      company: 'Otra'
    }));
    const request = assertQuedoEnAcme(created);
    await assertAjenaNoDecide(request.id);
    const propia = await aprobar('responsableAcme', 'responsable', request.id);
    assert.equal(propia.status, 403, propia.text);
  });

  it('el responsable de su empresa aprueba la solicitud y el compilador se entera', async () => {
    const created = await crear('empleado', 'empleado-solicitar-visitas', pedido({
      persona: { name: 'Lara Ruiz', dni: '30111007' },
      empresaId: 'otra',
      company: 'Otra'
    }));
    const request = assertQuedoEnAcme(created);
    const ok = await aprobar('responsableAcme', 'responsable', request.id);
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.request.estado, 'aprobada');
    assert.equal(ok.body.request.empresaId, 'acme');
    const auth = mem.getDoc('authorizations', ok.body.request.grantId);
    assert.equal(auth.active, true);
    assert.equal(auth.type, 'temporal');
    assert.equal(auth.company, 'Acme');
    assert.deepEqual(auth.allowedDoorIds, ['p1', 'p2']);
    const dirty = mem.getDoc('sites/principal/compiled', '_dirty');
    assert.ok(Array.isArray(dirty.auths) && dirty.auths.includes(ok.body.request.grantId));
    const personId = ok.body.request.persona && ok.body.request.persona.personId;
    assert.ok(personId);
    assert.equal(mem.getDoc('people', personId).active, true);
  });

  it('aprobar la visita de su empresa publica el pase', async () => {
    const created = await crear('anfitrion', 'empleado-solicitar-visitas', pedido({
      tipo: 'visita',
      persona: { name: 'Paz Núñez', dni: '30111008' },
      empresaId: 'otra'
    }));
    const request = assertQuedoEnAcme(created);
    const ok = await aprobar('responsableAcme', 'responsable', request.id);
    assert.equal(ok.status, 200, ok.text);
    const visita = mem.getDoc('visitas', ok.body.request.grantId);
    assert.equal(visita.estado, 'autorizada');
    assert.equal(visita.empresaId, 'acme');
    assert.equal(visita.empresaNombre, 'Acme');
    assert.deepEqual(visita.allowedDoorIds, ['p1', 'p2']);
    const dirty = mem.getDoc('sites/principal/compiled', '_dirty');
    assert.ok(Array.isArray(dirty.visitas) && dirty.visitas.includes(ok.body.request.grantId));
  });

  it('el guardia sigue pudiendo pedir para otra empresa', async () => {
    const created = await crear('guardia', 'guardia', pedido({
      persona: { name: 'Galo Vera', dni: '30111009' },
      empresaId: 'otra'
    }));
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.request.empresaId, 'otra');
    assert.equal(created.body.request.empresaNombre, 'Otra');
    const lista = await verPendientes('responsableOtra', 'responsable');
    assert.equal(lista.body.requests.some((row) => row.id === created.body.request.id), true);
    const ok = await aprobar('responsableOtra', 'responsable', created.body.request.id);
    assert.equal(ok.status, 200, ok.text);
    const auth = mem.getDoc('authorizations', ok.body.request.grantId);
    assert.equal(auth.active, true);
    assert.equal(auth.company, 'Otra');
  });

  it('el pre-registro de guardia sigue aceptando la empresa del cuerpo', async () => {
    const res = await srv.request('POST', '/api/guard/pre-register', {
      token: tokenFor('guardia', 'guardia'),
      body: {
        type: 'temporal',
        name: 'Teo Marín',
        idNumber: '30111010',
        empresaId: 'otra',
        company: 'Otra',
        destinoId: 'planta',
        notes: 'Pre-registro de guardia para otra empresa'
      }
    });
    assert.equal(res.status, 201, res.text);
    const request = res.body.request;
    assert.equal(request.empresaId, 'otra');
    assert.equal(mem.getDoc('accessRequests', request.id).empresaId, 'otra');
  });

  it('admin y quien aprueba todas siguen eligiendo la empresa', async () => {
    const comoAdmin = await crear('admin', 'admin', pedido({
      persona: { name: 'Ada Admin', dni: '30111011' },
      empresaId: 'otra'
    }));
    assert.equal(comoAdmin.status, 201, comoAdmin.text);
    assert.equal(comoAdmin.body.request.empresaId, 'otra');
    const comoJefe = await crear('jefe', 'supervisor', pedido({
      persona: { name: 'Juana Jefe', dni: '30111012' },
      empresaId: 'otra',
      company: 'Otra'
    }));
    assert.equal(comoJefe.status, 201, comoJefe.text);
    assert.equal(comoJefe.body.request.empresaId, 'otra');
    assert.equal(comoJefe.body.request.empresaNombre, 'Otra');
  });

  it('una entrada excepcional del empleado deja la solicitud en su empresa', async () => {
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('empleadoEntrada', 'empleado-solicitar-visitas'),
      body: {
        type: 'personal',
        movementType: 'ingreso',
        name: 'Eva Entrada',
        idNumber: '30111013',
        company: 'Otra',
        empresaId: 'otra',
        destination: 'Planta',
        destinoId: 'planta',
        allowAccessOverride: true,
        exceptionalReason: 'Necesita entrar a planta hoy'
      }
    });
    assert.equal(res.status, 201, res.text);
    assert.ok(res.body.accessRequest && res.body.accessRequest.id);
    const stored = mem.getDoc('accessRequests', res.body.accessRequest.id);
    assert.equal(stored.empresaId, 'acme');
    assert.equal(stored.empresaNombre, 'Acme');
    assert.equal(stored.persona.empresaId, 'acme');
    assert.equal(stored.tipo, 'temporal');
    await assertAjenaNoDecide(res.body.accessRequest.id);
  });
});
