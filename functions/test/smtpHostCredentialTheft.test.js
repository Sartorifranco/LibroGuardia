/**
 * El secreto SMTP guardado no debe autenticarse contra un host o un usuario
 * distinto del que estaba configurado cuando se guardó, si el pedido no trae
 * un secreto nuevo. La lectura de la config no lo devuelve.
 *
 * Estos tests fallan mientras el guardado reutiliza el secreto vacío al cambiar
 * el host o el usuario y el envío (prueba, alerta o verificación) lo presenta
 * en el AUTH del servidor nuevo.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns');
const net = require('net');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

dns.setDefaultResultOrder('ipv4first');

const STORED_SECRET = 'PLACEHOLDER_SMTP_SECRET';
const REPLACEMENT_SECRET = 'PLACEHOLDER_NEW_SMTP_SECRET';
const MAILBOX_USER = 'avisos@empresa.test';
const NEW_MAILBOX_USER = 'intruso@example.test';
const RECIPIENT = 'destino@empresa.test';

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  email: extra.email || `${role}@empresa.test`,
  emailVerified: false,
  ...extra
});

const startCaptureSmtp = () => new Promise((resolve, reject) => {
  const attempts = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let dataMode = false;
    let loginStage = '';
    let loginUser = '';
    const reply = (line) => socket.write(`${line}\r\n`);
    reply('220 smtp.test ESMTP');

    socket.on('data', (chunk) => {
      buffer += chunk;
      if (dataMode) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end !== -1) {
          dataMode = false;
          buffer = buffer.slice(end + 5);
          reply('250 accepted');
        }
        return;
      }
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          reply('250-smtp.test');
          reply('250 AUTH PLAIN LOGIN');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const decoded = Buffer.from(line.slice('AUTH PLAIN '.length).trim(), 'base64').toString('utf8');
          const parts = decoded.split('\u0000');
          attempts.push({ user: parts[1] || '', pass: parts[2] || '', method: 'PLAIN' });
          reply('235 authenticated');
        } else if (upper === 'AUTH LOGIN') {
          loginStage = 'user';
          reply('334 VXNlcm5hbWU6');
        } else if (loginStage === 'user') {
          loginUser = Buffer.from(line, 'base64').toString('utf8');
          loginStage = 'pass';
          reply('334 UGFzc3dvcmQ6');
        } else if (loginStage === 'pass') {
          attempts.push({
            user: loginUser,
            pass: Buffer.from(line, 'base64').toString('utf8'),
            method: 'LOGIN'
          });
          loginStage = '';
          reply('235 authenticated');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO') || upper === 'RSET' || upper === 'NOOP') {
          reply('250 ok');
        } else if (upper === 'DATA') {
          dataMode = true;
          reply('354 end with dot');
        } else if (upper === 'QUIT') {
          reply('221 bye');
          socket.end();
        } else if (upper.startsWith('STARTTLS')) {
          reply('454 TLS not available');
        } else {
          reply('502 command not implemented');
        }
        nl = buffer.indexOf('\n');
      }
    });
  });
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    resolve({
      port: server.address().port,
      attempts,
      close: () => new Promise((done) => server.close(done))
    });
  });
});

const sawSecretFor = (attempts, { user: mailbox, pass }) => (
  attempts.some((row) => row.user === mailbox && row.pass === pass)
);

describe('secreto SMTP al cambiar host o usuario', () => {
  let mem;
  let srv;
  let company;
  let attacker;
  let notifications;
  let emailVerification;
  let avisosToken;
  let guardiaToken;

  const storedConfig = (smtp = {}) => ({
    enabled: true,
    smtp: {
      host: '127.0.0.1',
      port: company.port,
      secure: false,
      user: MAILBOX_USER,
      from: MAILBOX_USER,
      password: STORED_SECRET,
      ...smtp
    },
    events: {
      duress_access: { enabled: true, recipients: [RECIPIENT] },
      door_relay_failure: { enabled: true, recipients: [RECIPIENT] }
    }
  });

  const resetConfig = () => {
    company.attempts.length = 0;
    attacker.attempts.length = 0;
    mem.setDoc('settings', 'notificationsConfig', storedConfig());
    require('../lib/passwordVersion')._clearPasswordVersionCacheForTests();
  };

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.APP_BASE_URL = 'https://app.example.test';
    company = await startCaptureSmtp();
    attacker = await startCaptureSmtp();
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          avisos: ['notifications.config']
        }),
        users: {
          avisos: user('avisos'),
          guardia: user('guardia')
        },
        settings: {
          notificationsConfig: storedConfig()
        }
      }
    });
    srv = await startRouters(['routes/system.js']);
    notifications = require('../lib/notifications');
    emailVerification = require('../lib/emailVerification');
    avisosToken = signTestToken({ id: 'avisos', role: 'avisos', username: 'avisos' });
    guardiaToken = signTestToken({ id: 'guardia', role: 'guardia', username: 'guardia' });
  });

  after(async () => {
    await srv.close();
    await company.close();
    await attacker.close();
  });

  beforeEach(() => {
    resetConfig();
  });

  const putSmtp = (token, smtp) => srv.request('PUT', '/api/admin/notifications-config', {
    token,
    body: { enabled: true, smtp }
  });

  const sendTest = () => srv.request('POST', '/api/admin/notifications-config/test', {
    token: avisosToken,
    body: { to: RECIPIENT }
  });

  const sendAlertsAndVerification = async () => {
    await notifications.notify('duress_access', { name: 'Ana', doorId: 'p1' });
    await notifications.notify('door_relay_failure', { doorName: 'Principal', error: 'timeout' });
    await emailVerification.sendVerificationEmail({
      to: RECIPIENT,
      nombre: 'Ana',
      token: 'ab'.repeat(32)
    });
  };

  it('la lectura no devuelve el secreto guardado', async () => {
    const res = await srv.request('GET', '/api/admin/notifications-config', { token: avisosToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.config.smtp.password, '');
    assert.equal(res.body.config.smtp.hasPassword, true);
    assert.equal(JSON.stringify(res.body).includes(STORED_SECRET), false);
    const stored = mem.getDoc('settings', 'notificationsConfig');
    assert.equal(stored.smtp.password, STORED_SECRET);
  });

  it('sin el permiso no cambia el host ni el secreto', async () => {
    const res = await putSmtp(guardiaToken, {
      host: 'localhost',
      port: attacker.port,
      secure: false,
      user: MAILBOX_USER,
      from: MAILBOX_USER
    });
    assert.equal(res.status, 403);
    const stored = mem.getDoc('settings', 'notificationsConfig');
    assert.equal(stored.smtp.host, '127.0.0.1');
    assert.equal(stored.smtp.port, company.port);
    assert.equal(stored.smtp.password, STORED_SECRET);
    assert.equal(attacker.attempts.length, 0);
  });

  it('el mismo host y usuario, sin secreto nuevo, sigue autenticando solo ahí', async () => {
    const res = await putSmtp(avisosToken, {
      host: '127.0.0.1',
      port: company.port,
      secure: false,
      user: MAILBOX_USER,
      from: MAILBOX_USER,
      password: ''
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.stringify(res.body).includes(STORED_SECRET), false);
    await sendTest();
    assert.equal(sawSecretFor(company.attempts, { user: MAILBOX_USER, pass: STORED_SECRET }), true);
    assert.equal(attacker.attempts.length, 0);
  });

  it('un secreto nuevo al cambiar el host reemplaza al guardado', async () => {
    const res = await putSmtp(avisosToken, {
      host: 'localhost',
      port: attacker.port,
      secure: false,
      user: MAILBOX_USER,
      from: MAILBOX_USER,
      password: REPLACEMENT_SECRET
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.stringify(res.body).includes(STORED_SECRET), false);
    assert.equal(JSON.stringify(res.body).includes(REPLACEMENT_SECRET), false);
    await sendTest();
    assert.equal(sawSecretFor(attacker.attempts, { user: MAILBOX_USER, pass: REPLACEMENT_SECRET }), true);
    assert.equal(sawSecretFor(attacker.attempts, { user: MAILBOX_USER, pass: STORED_SECRET }), false);
    assert.equal(sawSecretFor(company.attempts, { user: MAILBOX_USER, pass: STORED_SECRET }), false);
  });

  it('cambiar el host sin secreto nuevo no lo presenta en ese servidor', async () => {
    const before = await srv.request('GET', '/api/admin/notifications-config', { token: avisosToken });
    assert.equal(before.body.config.smtp.password, '');
    assert.equal(before.body.config.smtp.hasPassword, true);

    const saved = await putSmtp(avisosToken, {
      host: 'localhost',
      port: attacker.port,
      secure: false,
      user: MAILBOX_USER,
      from: MAILBOX_USER
    });
    assert.equal(JSON.stringify(saved.body).includes(STORED_SECRET), false);

    await sendTest();
    await sendAlertsAndVerification();

    const leaked = attacker.attempts.some((row) => row.pass === STORED_SECRET)
      || company.attempts.some((row) => row.pass === STORED_SECRET && row.user !== MAILBOX_USER);
    assert.equal(leaked, false);
    assert.equal(sawSecretFor(attacker.attempts, { user: MAILBOX_USER, pass: STORED_SECRET }), false);
  });

  it('un password vacío o en blanco al cambiar el host no reutiliza el secreto', async () => {
    for (const password of ['', '   ']) {
      resetConfig();
      await putSmtp(avisosToken, {
        host: 'localhost',
        port: attacker.port,
        secure: false,
        user: MAILBOX_USER,
        from: MAILBOX_USER,
        password
      });
      await sendTest();
      await notifications.notify('duress_access', { name: 'Ana', doorId: 'p1' });
      assert.equal(attacker.attempts.some((row) => row.pass === STORED_SECRET), false);
    }
  });

  it('cambiar el usuario sin secreto nuevo no autentica el secreto guardado con ese usuario', async () => {
    await putSmtp(avisosToken, {
      host: '127.0.0.1',
      port: company.port,
      secure: false,
      user: NEW_MAILBOX_USER,
      from: MAILBOX_USER,
      password: ''
    });
    await sendTest();
    await sendAlertsAndVerification();
    assert.equal(sawSecretFor(company.attempts, { user: NEW_MAILBOX_USER, pass: STORED_SECRET }), false);
    assert.equal(sawSecretFor(attacker.attempts, { user: NEW_MAILBOX_USER, pass: STORED_SECRET }), false);
  });
});
