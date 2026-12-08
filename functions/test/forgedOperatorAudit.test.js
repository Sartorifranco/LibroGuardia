/**
 * Spec del hallazgo: POST /api/access/validar no debe atribuir el movimiento
 * al guardId del body. El libro (GET /api/entries) muestra registeredBy.
 *
 * Estos tests fallan mientras el servidor guarde el id del body como guardia
 * y como quien registró. Pasan cuando ambos campos quedan en el id de la
 * sesión (el mismo criterio que POST /api/entries).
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

const VICTIM_ID = 'supervisor.noche';
const VICTIM_USERNAME = 'supervisor.noche';
const UNKNOWN_OPERATOR = 'operador.que.no.existe';

const user = (id, role, extra = {}) => ({
  username: extra.username || id,
  role,
  active: true,
  passwordVersion: 1,
  permissions: extra.permissions || []
});

const tokenFor = (id, role, extra = {}) => signTestToken({
  id,
  role,
  username: extra.username || id,
  ...extra
});

describe('validar acceso no acepta el operador del body', () => {
  let mem;
  let srv;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          kiosk_puerta: ['access.kiosk']
        }),
        users: {
          'guardia.turno': user('guardia.turno', 'guardia'),
          'monitoreo.sala': user('monitoreo.sala', 'monitoreo'),
          'kiosk.molinete': user('kiosk.molinete', 'kiosk_puerta', {
            permissions: ['access.kiosk']
          }),
          [VICTIM_ID]: user(VICTIM_ID, 'supervisor', { username: VICTIM_USERNAME }),
          'empleado.visita': user('empleado.visita', 'empleado-visitas')
        },
        people: {
          'persona-1': {
            dniNormalized: '30111222',
            nombre: 'Ana Sistemas',
            active: true,
            nameKey: 'ana sistemas'
          }
        },
        authorizations: {
          'auth-perm': {
            personId: 'persona-1',
            type: 'permanent',
            active: true,
            daysOfWeek: null,
            timeWindow: null
          }
        }
      }
    });
    srv = await startRouters(['routes/access.js', 'routes/entries.js']);
  });

  after(async () => {
    await srv.close();
  });

  const bookRow = async (entryId) => {
    const stored = mem.getDoc('entries', entryId);
    assert.ok(stored, `no se escribió el movimiento ${entryId}`);
    // El harness guarda serverTimestamp como texto. El libro filtra por
    // timestamp del día; se reemplaza solo ese campo para que la consulta
    // real de GET /api/entries incluya la fila. No se toca quién la registró.
    mem.setDoc('entries', entryId, {
      ...stored,
      timestamp: { toMillis: () => Date.now() }
    });
    const book = await srv.request('GET', '/api/entries', {
      token: tokenFor(VICTIM_ID, 'supervisor')
    });
    assert.equal(book.status, 200, book.text);
    const row = (book.body.entries || []).find((entry) => entry.id === entryId);
    assert.ok(row, `el libro no lista ${entryId}`);
    return { stored: mem.getDoc('entries', entryId), row };
  };

  const assertSessionOperator = ({ stored, row }, sessionId, sessionUsername) => {
    // Lo que ve quien abre el libro o lo exporta.
    assert.equal(row.registeredByUsername, sessionUsername);
    assert.notEqual(row.registeredByUsername, VICTIM_USERNAME);
    assert.notEqual(row.registeredByUsername, 'Desconocido');
    assert.equal(row.registeredBy, sessionId);
    assert.equal(row.guardId, sessionId);
    assert.equal(stored.registeredBy, sessionId);
    assert.equal(stored.guardId, sessionId);
  };

  const validar = async (actor, body) => {
    const res = await srv.request('POST', '/api/access/validar', {
      token: tokenFor(actor.id, actor.role, { username: actor.claimUsername || actor.id }),
      body
    });
    assert.equal(res.status, 200, res.text);
    assert.ok(res.body.entryId, res.text);
    return res.body;
  };

  it('un guardia no puede poner a otro operador en un ingreso denegado', async () => {
    const actor = { id: 'guardia.turno', role: 'guardia' };
    const result = await validar(actor, {
      dni: '99999999',
      nombre: 'Nadie',
      apellido: 'Conoce',
      tipoMovimiento: 'ingreso',
      guardId: VICTIM_ID
    });
    assert.equal(result.authorized, false);
    const shown = await bookRow(result.entryId);
    assert.equal(shown.stored.entrySource, 'kiosk');
    assertSessionOperator(shown, actor.id, actor.id);
  });

  it('un guardia no puede poner a otro operador en un ingreso autorizado', async () => {
    const actor = { id: 'guardia.turno', role: 'guardia' };
    const result = await validar(actor, {
      dni: '30111222',
      nombre: 'Ana',
      apellido: 'Sistemas',
      tipoMovimiento: 'ingreso',
      channel: 'manual',
      guardId: VICTIM_ID
    });
    assert.equal(result.authorized, true);
    const shown = await bookRow(result.entryId);
    assert.equal(shown.stored.entrySource, 'manual');
    assertSessionOperator(shown, actor.id, actor.id);
  });

  it('monitoreo, que solo tiene entries.create, tampoco elige el operador', async () => {
    const actor = { id: 'monitoreo.sala', role: 'monitoreo' };
    const result = await validar(actor, {
      dni: '88888888',
      nombre: 'Otra',
      apellido: 'Persona',
      guardId: VICTIM_ID
    });
    assert.equal(result.authorized, false);
    const shown = await bookRow(result.entryId);
    assertSessionOperator(shown, actor.id, actor.id);
  });

  it('la cuenta de kiosco no puede firmar el movimiento con un guardia', async () => {
    const actor = { id: 'kiosk.molinete', role: 'kiosk_puerta' };
    const result = await validar(actor, {
      dni: '77777777',
      nombre: 'Visita',
      apellido: 'Kiosco',
      guardId: VICTIM_ID
    });
    assert.equal(result.authorized, false);
    const shown = await bookRow(result.entryId);
    assertSessionOperator(shown, actor.id, actor.id);
  });

  it('un id de operador desconocido no queda como Desconocido en el libro', async () => {
    const actor = { id: 'guardia.turno', role: 'guardia' };
    const result = await validar(actor, {
      dni: '66666666',
      nombre: 'Sin',
      apellido: 'Ficha',
      guardId: UNKNOWN_OPERATOR
    });
    const shown = await bookRow(result.entryId);
    assertSessionOperator(shown, actor.id, actor.id);
  });

  it('si el claim username del token no es el id, se guarda el id de la sesión', async () => {
    const actor = {
      id: 'guardia.turno',
      role: 'guardia',
      claimUsername: 'claim-que-no-es-el-id'
    };
    const result = await validar(actor, {
      dni: '55555555',
      nombre: 'Claim',
      apellido: 'Distinto',
      guardId: VICTIM_ID,
      registeredBy: VICTIM_ID
    });
    const shown = await bookRow(result.entryId);
    assert.notEqual(shown.stored.registeredBy, actor.claimUsername);
    assert.notEqual(shown.stored.guardId, actor.claimUsername);
    assertSessionOperator(shown, actor.id, actor.id);
  });

  it('un empleado de visitas no puede validar acceso', async () => {
    const res = await srv.request('POST', '/api/access/validar', {
      token: tokenFor('empleado.visita', 'empleado-visitas'),
      body: { dni: '30111222', guardId: VICTIM_ID }
    });
    assert.equal(res.status, 403);
  });
});
