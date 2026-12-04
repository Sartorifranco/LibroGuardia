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

// Placeholders de prueba. No son secretos del predio.
const REGISTRATION_PASSWORD = 'placeholder-register';
const CONFIRMED_PASSWORD = 'placeholder-confirm';
const OFFICE_PASSWORD = 'placeholder-office';

const COMPANY_DOMAIN = 'bacarsa.com.ar';
const ATTACKER_EMAIL = 'ajeno@bacarsa.com.ar';
const TAKEN_EMAIL = 'tomada@bacarsa.com.ar';
const LINK_ONLY_EMAIL = 'sololink@bacarsa.com.ar';
const OFFICE_EMAIL = 'oficina@bacarsa.com.ar';

const issuedToken = (res) => Boolean(res.body && res.body.token);

const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

const pedido = (tipo, dni) => ({
  tipo,
  persona: { name: 'Persona en la solicitud', dni },
  empresaId: 'cliente',
  destinoId: 'planta',
  desde: isoDay(1),
  hasta: isoDay(3),
  motivo: 'Ingreso a planta'
});

describe('autoregistro sin confirmar el mail no pide acceso ni conserva la clave', () => {
  let mem;
  let srv;
  const sent = [];
  let previousAppBaseUrl;

  const sessionFor = (email) => signTestToken({
    id: email,
    username: email,
    role: 'empleado-solicitar-visitas'
  });

  const linkTokenFor = (email) => {
    const message = sent.find((item) => (
      Array.isArray(item.to) && item.to.includes(email) && /\/empleado\/verificar\//.test(item.text || '')
    ));
    const match = message && String(message.text).match(/\/empleado\/verificar\/([0-9a-f]{64})/);
    return match ? match[1] : null;
  };

  const register = (email, nombre) => srv.request('POST', '/api/auth/self-register', {
    body: { email, password: REGISTRATION_PASSWORD, nombre }
  });

  const login = (email, password) => srv.request('POST', '/api/auth/login', {
    body: { username: email, password }
  });

  before(async () => {
    previousAppBaseUrl = process.env.APP_BASE_URL;
    process.env.APP_BASE_URL = 'https://app.example.test';
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const officeHash = await bcrypt.hash(OFFICE_PASSWORD, 4);
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs(),
        empresas: {
          cliente: { nombre: 'Bacarsa', activa: true, dominiosPermitidos: [COMPANY_DOMAIN] }
        },
        destinos: {
          planta: { nombre: 'Planta', activo: true, doorIds: ['puerta-1', 'puerta-2'] }
        },
        settings: {
          visitas: { dominiosAnfitrion: [COMPANY_DOMAIN] },
          notificationsConfig: {
            enabled: true,
            smtp: {
              host: 'smtp.invalid',
              port: 587,
              secure: false,
              user: '',
              password: '',
              from: 'avisos@example.test'
            }
          }
        },
        users: {
          responsable: {
            username: 'responsable',
            role: 'responsable',
            active: true,
            passwordVersion: 1,
            permissions: [],
            empresaId: 'cliente',
            email: 'responsable@bacarsa.com.ar',
            nombre: 'Responsable',
            emailVerified: true
          },
          [OFFICE_EMAIL]: {
            username: OFFICE_EMAIL,
            email: OFFICE_EMAIL,
            role: 'empleado-solicitar-visitas',
            active: true,
            password: officeHash,
            passwordVersion: 1,
            permissions: [],
            empresaId: 'cliente',
            nombre: 'Creado por la oficina',
            selfRegistered: false
          }
        }
      },
      stubs: {
        'lib/notifications/email.js': {
          id: 'email',
          buildTransport() {
            throw new Error('el test no abre SMTP');
          },
          async sendNotification(message) {
            sent.push({
              to: Array.isArray(message.to) ? message.to.slice() : [],
              subject: message.subject || '',
              text: message.text || ''
            });
            return { sent: true, via: 'email', messageId: 'local', accepted: message.to };
          }
        }
      }
    });
    srv = await startRouters(['routes/auth.js', 'routes/accessRequests.js']);
    const seeded = await srv.request('POST', '/api/auth/self-register', {
      body: { email: ATTACKER_EMAIL, password: REGISTRATION_PASSWORD, nombre: 'Nombre ajeno' }
    });
    if (seeded.status !== 201) throw new Error(`no se pudo autoregistrar: ${seeded.status}`);
  });

  after(async () => {
    await srv.close();
    if (previousAppBaseUrl === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = previousAppBaseUrl;
  });

  beforeEach(() => { sent.length = 0; });

  it('entrar con la clave del autoregistro no entrega token mientras el mail sigue sin confirmar', async () => {
    const stored = mem.getDoc('users', ATTACKER_EMAIL);
    assert.equal(stored.active, true);
    assert.equal(stored.emailVerified, false);
    assert.equal(stored.selfRegistered, true);
    assert.equal(stored.role, 'empleado-solicitar-visitas');

    const attempt = await login(ATTACKER_EMAIL, REGISTRATION_PASSWORD);
    assert.equal(issuedToken(attempt), false);
    assert.ok(attempt.status === 401 || attempt.status === 403);
  });

  const pideSinConfirmar = async (tipo, dni) => {
    const stored = mem.getDoc('users', ATTACKER_EMAIL);
    assert.equal(stored.emailVerified, false);
    const token = sessionFor(ATTACKER_EMAIL);
    const res = await srv.request('POST', '/api/requests', { token, body: pedido(tipo, dni) });
    assert.equal(res.status, 403);
    assert.equal(res.body && res.body.code, 'email_no_verificado');

    const propias = await srv.request('GET', '/api/requests?estado=abiertas', { token });
    assert.equal(propias.status, 200);
    const dnis = (propias.body.requests || []).map((row) => row.persona && row.persona.dni);
    assert.equal(dnis.includes(dni), false);

    const bandeja = await srv.request('GET', '/api/requests?estado=abiertas', {
      token: signTestToken({ id: 'responsable', username: 'responsable', role: 'responsable' })
    });
    assert.equal(bandeja.status, 200);
    const ajenas = (bandeja.body.requests || []).map((row) => row.persona && row.persona.dni);
    assert.equal(ajenas.includes(dni), false);
  };

  it('una citación sin mail confirmado no se guarda', async () => {
    await pideSinConfirmar('citacion', '40111001');
  });

  it('una temporal sin mail confirmado no se guarda', async () => {
    await pideSinConfirmar('temporal', '40111002');
  });

  it('una excepción sin mail confirmado no se guarda', async () => {
    await pideSinConfirmar('excepcion', '40111003');
  });

  it('una visita sin mail confirmado sigue rechazada', async () => {
    await pideSinConfirmar('visita', '40111004');
  });

  it('con el mail confirmado el mismo rol sí pide una temporal y la aprobación abre esas puertas', async () => {
    const hash = await bcrypt.hash(OFFICE_PASSWORD, 4);
    mem.setDoc('users', 'confirmado@bacarsa.com.ar', {
      username: 'confirmado@bacarsa.com.ar',
      email: 'confirmado@bacarsa.com.ar',
      role: 'empleado-solicitar-visitas',
      active: true,
      password: hash,
      passwordVersion: 1,
      permissions: [],
      empresaId: 'cliente',
      nombre: 'Empleado confirmado',
      selfRegistered: true,
      emailVerified: true
    });
    const token = sessionFor('confirmado@bacarsa.com.ar');
    const created = await srv.request('POST', '/api/requests', {
      token,
      body: pedido('temporal', '40111009')
    });
    assert.equal(created.status, 201, created.text);
    const approved = await srv.request('POST', `/api/requests/${created.body.request.id}/approve`, {
      token: signTestToken({ id: 'responsable', username: 'responsable', role: 'responsable' }),
      body: { nota: 'Ingreso de planta' }
    });
    assert.equal(approved.status, 200, approved.text);
    const auth = mem.getDoc('authorizations', approved.body.request.grantId);
    assert.equal(auth.active, true);
    assert.deepEqual(auth.allowedDoorIds, ['puerta-1', 'puerta-2']);
    assert.equal(auth.accessRequestId, created.body.request.id);
  });

  const confirmarConClaveNueva = async (email) => {
    const reg = await register(email, 'Quien tiene el mail');
    assert.equal(reg.status, 201, reg.text);
    const link = linkTokenFor(email);
    assert.ok(link);
    const verified = await srv.request('POST', '/api/public/empleado/verificar', {
      body: { token: link, password: CONFIRMED_PASSWORD }
    });
    assert.equal(verified.status, 200, verified.text);
    assert.equal(mem.getDoc('users', email).emailVerified, true);
  };

  it('después de confirmar, la clave elegida en el autoregistro no entra', async () => {
    const email = 'clavevieja@bacarsa.com.ar';
    await confirmarConClaveNueva(email);
    const vieja = await login(email, REGISTRATION_PASSWORD);
    assert.equal(issuedToken(vieja), false);
    assert.notEqual(vieja.status, 200);
  });

  it('después de confirmar, entra la clave nueva que viajó con el link', async () => {
    const email = 'clavenueva@bacarsa.com.ar';
    await confirmarConClaveNueva(email);
    const nueva = await login(email, CONFIRMED_PASSWORD);
    assert.equal(nueva.status, 200);
    assert.equal(issuedToken(nueva), true);
    const ok = await srv.request('POST', '/api/requests', {
      token: nueva.body.token,
      body: pedido('citacion', '40111022')
    });
    assert.equal(ok.status, 201, ok.text);
  });

  it('la sesión armada antes de confirmar el mail queda rechazada', async () => {
    const email = 'sesionprevia@bacarsa.com.ar';
    const reg = await register(email, 'Sesión previa');
    assert.equal(reg.status, 201, reg.text);
    const previa = sessionFor(email);
    const link = linkTokenFor(email);
    assert.ok(link);
    const verified = await srv.request('POST', '/api/public/empleado/verificar', {
      body: { token: link, password: CONFIRMED_PASSWORD }
    });
    assert.equal(verified.status, 200, verified.text);
    const rechazada = await srv.request('POST', '/api/requests', {
      token: previa,
      body: pedido('citacion', '40111021')
    });
    assert.equal(rechazada.status, 401);
  });

  it('confirmar el link sin clave nueva no deja usable la clave del autoregistro', async () => {
    const reg = await register(LINK_ONLY_EMAIL, 'Link solo');
    assert.equal(reg.status, 201, reg.text);
    const link = linkTokenFor(LINK_ONLY_EMAIL);
    assert.ok(link);
    await srv.request('POST', '/api/public/empleado/verificar', { body: { token: link } });
    const attempt = await login(LINK_ONLY_EMAIL, REGISTRATION_PASSWORD);
    assert.equal(issuedToken(attempt), false);
    assert.notEqual(attempt.status, 200);
  });

  it('un segundo autoregistro no reemplaza la clave de la cuenta sin confirmar', async () => {
    const first = await register(TAKEN_EMAIL, 'Primero');
    assert.equal(first.status, 201, first.text);
    const beforeHash = mem.getDoc('users', TAKEN_EMAIL).password;
    const second = await register(TAKEN_EMAIL, 'Después');
    assert.equal(second.status, 409);
    assert.equal(mem.getDoc('users', TAKEN_EMAIL).password, beforeHash);
    assert.equal(mem.getDoc('users', TAKEN_EMAIL).emailVerified, false);
  });

  it('una cuenta de la oficina sin el flag de confirmación sigue entrando', async () => {
    const attempt = await login(OFFICE_EMAIL, OFFICE_PASSWORD);
    assert.equal(attempt.status, 200);
    assert.equal(issuedToken(attempt), true);
    assert.equal(mem.getDoc('users', OFFICE_EMAIL).emailVerified, undefined);
  });
});
