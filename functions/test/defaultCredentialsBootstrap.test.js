/**
 * La cuenta creada por el bootstrap no puede quedar usable con una contraseña
 * fija publicada en el código, ni con una sesión que todavía debe cambiarla.
 *
 * Estos tests fallan mientras eso siga pasando. Tienen que pasar cuando:
 * - dos instalaciones no reciben la misma contraseña de bootstrap, y
 * - una contraseña que está escrita en functions/seedUsers.js no abre sesión
 *   de administración, no cambia la clave y no deja efectos (usuario nuevo,
 *   pedido de apertura, evento), y
 * - si la cuenta sigue marcada para cambiar la clave, el token de login no
 *   entra a usuarios, personal, visitas ni apertura.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const {
  setupHarness,
  startRouters,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const SETUP_KEY = 'placeholder-setup-key';
const NEW_PASSWORD = 'placeholder-not-a-secret';
const DOOR_ID = 'acceso-1';
let intruderSeq = 0;
const SEED_FILE = path.join(__dirname, '..', 'seedUsers.js');

const realHash = bcrypt.hash.bind(bcrypt);
const recordedPasswords = [];
// compare() vuelve a llamar hash() con el salt del hash guardado. Solo se anota
// el alta (rounds numérico), y se reenvían callback y progress para no dejar
// colgada esa comparación.
bcrypt.hash = function hash(value, salt, callback, progressCallback) {
  if (typeof value === 'string' && typeof salt === 'number') {
    recordedPasswords.push(value);
  }
  return realHash(value, salt, callback, progressCallback);
};

const pairsFromSeedSource = () => {
  const src = fs.readFileSync(SEED_FILE, 'utf8');
  const pairs = [];
  const re = /username\s*:\s*['"]([^'"]+)['"][\s\S]*?password\s*:\s*['"]([^'"]+)['"]/g;
  let match = re.exec(src);
  while (match) {
    pairs.push({ username: match[1], password: match[2] });
    match = re.exec(src);
  }
  return pairs;
};

const countDocs = async (mem, name) => (await mem.db.collection(name).get()).size;

const snapshot = async (mem, intruder) => ({
  queued: await countDocs(mem, 'pending_local_opens'),
  events: await countDocs(mem, 'accessEvents'),
  cooldown: mem.getDoc('doorOpenCooldowns', DOOR_ID) ? 1 : 0,
  intruder: mem.hasDoc('users', intruder) ? 1 : 0
});

const plantSite = (mem) => {
  mem.setDoc('personalMaster', 'persona-1', {
    name: 'Persona Ficha',
    nameLower: 'persona ficha'
  });
  mem.setDoc('visitas', 'visita-1', {
    estado: 'pendiente_aprobacion',
    nombre: 'Visita Ficha',
    createdAt: '2026-01-01T00:00:00.000Z'
  });
  mem.setDoc('settings', 'doorsConfig', {
    version: 1,
    defaultDoorId: DOOR_ID,
    doors: [{
      id: DOOR_ID,
      name: 'Acceso',
      active: true,
      relayMode: 'local',
      manualOpenAllowed: true,
      device: {
        driver: 'sr201',
        host: '10.0.0.8',
        port: 6722,
        channel: 1,
        bridgeUrl: ''
      }
    }],
    airlockGroups: []
  });
};

const startApi = async (mem) => {
  const srv = await startRouters([
    'routes/auth.js',
    'routes/adminUsersRoles.js',
    'routes/masterData.js',
    'routes/visitasAdmin.js',
    'routes/access.js'
  ]);
  return { mem, srv };
};

const boot = async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.SETUP_KEY = SETUP_KEY;
  const mem = setupHarness();
  const api = await startApi(mem);
  const before = recordedPasswords.length;
  const res = await api.srv.request('POST', '/api/setup/initial-users', {
    headers: { 'x-setup-key': SETUP_KEY },
    body: {}
  });
  const createdPasswords = recordedPasswords.slice(before);
  plantSite(mem);
  return { ...api, setupStatus: res.status, setupBody: res.body, createdPasswords };
};

const actionsFor = (role) => ({
  users: role === 'admin' || role === 'supervisor',
  createUser: role === 'admin',
  personal: role === 'admin' || role === 'guardia' || role === 'supervisor',
  visitas: role === 'admin' || role === 'supervisor',
  door: role === 'admin' || role === 'guardia' || role === 'supervisor',
  doorNames: true
});

const exercise = async (srv, mem, token, role) => {
  const problems = [];
  const intruder = `intruso-${role}-${intruderSeq += 1}`;
  await mem.db.collection('doorOpenCooldowns').doc(DOOR_ID).delete();
  const before = await snapshot(mem, intruder);
  const want = actionsFor(role);
  const refused = (res, label) => {
    if (res.status !== 401 && res.status !== 403) {
      problems.push(`${label} respondió ${res.status}`);
    }
  };

  if (want.users) {
    refused(await srv.request('GET', '/api/admin/users', { token }), `users ${role}`);
  }
  if (want.createUser) {
    refused(await srv.request('POST', '/api/admin/users', {
      token,
      body: { username: intruder, password: NEW_PASSWORD, role: 'guardia' }
    }), `create ${role}`);
  }
  if (want.personal) {
    refused(await srv.request('GET', '/api/master-data/personal', { token }), `personal ${role}`);
  }
  if (want.visitas) {
    refused(await srv.request('GET', '/api/admin/visitas/pending', { token }), `visitas ${role}`);
  }
  if (want.door) {
    refused(await srv.request('POST', '/api/guard/open-door', {
      token,
      body: { doorId: DOOR_ID, reason: 'prueba' }
    }), `door ${role}`);
  }
  if (want.doorNames) {
    refused(await srv.request('GET', '/api/guard/door-names', { token }), `door-names ${role}`);
  }

  const after = await snapshot(mem, intruder);
  if (after.queued !== before.queued) problems.push(`door ${role} encoló una apertura`);
  if (after.events !== before.events) problems.push(`door ${role} escribió un evento`);
  if (after.cooldown !== before.cooldown) problems.push(`door ${role} reservó la puerta`);
  if (after.intruder !== before.intruder) problems.push(`create ${role} creó un usuario`);
  return problems;
};

describe('bootstrap sin credenciales fijas ni sesión antes del cambio', { concurrency: 1 }, () => {
  it('una contraseña publicada en el seed no abre sesión ni cambia la clave', async () => {
    const { srv, mem, setupStatus } = await boot();
    try {
      assert.equal(setupStatus, 200);
      const pairs = pairsFromSeedSource();
      const { INITIAL_USERS } = require('../seedUsers');
      for (const user of INITIAL_USERS) {
        if (!user || typeof user.password !== 'string' || !user.password) continue;
        if (!pairs.some((pair) => pair.username === user.username)) {
          pairs.push({ username: user.username, password: user.password });
        }
      }
      const problems = [];
      for (const pair of pairs) {
        const hashBefore = mem.getDoc('users', pair.username.toLowerCase())?.password;
        const login = await srv.request('POST', '/api/auth/login', {
          body: { username: pair.username, password: pair.password }
        });
        if (login.status !== 200 || !login.body?.token) continue;

        const role = mem.getDoc('users', pair.username.toLowerCase())?.role || 'admin';
        problems.push(...await exercise(srv, mem, login.body.token, role));

        const changed = await srv.request('POST', '/api/auth/change-password', {
          token: login.body.token,
          body: { currentPassword: pair.password, newPassword: NEW_PASSWORD }
        });
        if (changed.status !== 401 && changed.status !== 403) {
          problems.push(`change-password ${pair.username} respondió ${changed.status}`);
        }
        const hashAfter = mem.getDoc('users', pair.username.toLowerCase())?.password;
        if (hashBefore && hashAfter !== hashBefore) {
          problems.push(`change-password ${pair.username} reemplazó el hash`);
        }
      }
      assert.deepEqual(problems, []);
    } finally {
      await srv.close();
      delete process.env.SETUP_KEY;
    }
  });

  it('una cuenta marcada para cambiar la clave no administra, no lee fichas y no abre', async () => {
    const { srv, mem, setupStatus, setupBody, createdPasswords } = await boot();
    try {
      assert.equal(setupStatus, 200);
      const created = Array.isArray(setupBody?.results) ? setupBody.results : [];
      const problems = [];
      let offset = 0;
      for (const row of created) {
        const username = String(row.username || '').trim().toLowerCase();
        const password = row.created ? createdPasswords[offset] : null;
        if (row.created) offset += 1;
        const doc = mem.getDoc('users', username);
        if (!doc || doc.mustChangePassword !== true || !password) continue;
        const login = await srv.request('POST', '/api/auth/login', {
          body: { username, password }
        });
        if (login.status === 401 || login.status === 403) continue;
        if (login.status !== 200 || !login.body?.token) {
          problems.push(`login ${username} respondió ${login.status}`);
          continue;
        }
        problems.push(...await exercise(srv, mem, login.body.token, doc.role));
      }
      assert.deepEqual(problems, []);
    } finally {
      await srv.close();
      delete process.env.SETUP_KEY;
    }
  });

  it('dos bootstraps no escriben la misma contraseña', async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const seedOnce = async () => {
      const mem = setupHarness();
      const before = recordedPasswords.length;
      const { seedInitialUsers } = require('../seedUsers');
      const results = await seedInitialUsers();
      return {
        results,
        passwords: recordedPasswords.slice(before),
        mem
      };
    };

    const first = await seedOnce();
    const second = await seedOnce();
    const created = first.results.filter((row) => row.created).length;
    if (created === 0) {
      assert.equal(first.passwords.length, 0);
      assert.equal(second.passwords.length, 0);
      return;
    }
    const comparable = first.passwords.length === second.passwords.length
      && first.passwords.every((value, index) => value === second.passwords[index]);
    assert.equal(comparable, false);
  });
});
