'use strict';

/**
 * El vivo del hub (/api/live) no puede entregar pasos a un operador sin permiso de libro.
 * Estas pruebas fallan mientras el feed solo exige una sesión válida.
 * Pasan cuando, antes de abrir el stream, se exige entries.view o reports.export
 * sobre el operador cargado de la base (el mismo criterio que /api/entries).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('../../../../functions/node_modules/bcryptjs');
const k = require('../_hubkit');
const { buildOperators } = require('../../../../functions/lib/siteCompiler/build');
const { maskIdNumber } = require('../../drivers/logger');

const PASSWORD = 'placeholder-password';
const NORA_DOC = '00000001';
const LEO_DOC = '00000002';
const NORA_NAME = 'Nora Plantel';
const LEO_NAME = 'Leo Rechazo';
const NORA_DOOR = 'Portón norte';
const LEO_DOOR = 'Molinete sur';

function usersOf(hash) {
  const doorOnly = [
    ['panel', 'panelista', ['guard.doors.panel'], { posts: ['p1'] }],
    ['monit', 'monitoreo-local', ['monitoring.doors.panel'], {}],
    ['fuerza', 'fuerza', ['puertas.estanco.forzar'], {}],
    ['anula', 'anula', ['access.manual_override'], {}],
    ['excepcion', 'excepcion', ['access.exceptional_entry'], {}],
    ['crea', 'crea', ['entries.create'], {}]
  ];
  const templates = {
    vacio: [],
    solo: ['entries.view'],
    empleado: ['visitas.view.own'],
    libro: ['access.manual_open', 'entries.view'],
    exporta: ['guard.doors.panel', 'reports.export'],
    cambiante: ['access.manual_open', 'entries.view']
  };
  const users = [
    {
      id: 'abre',
      username: 'abre',
      password: hash,
      role: 'vacio',
      active: true,
      permissions: ['access.manual_open'],
      posts: ['p1']
    },
    {
      id: 'libro',
      username: 'libro',
      password: hash,
      role: 'libro',
      active: true
    },
    {
      id: 'exporta',
      username: 'exporta',
      password: hash,
      role: 'exporta',
      active: true
    },
    {
      id: 'cambiante',
      username: 'cambiante',
      password: hash,
      role: 'cambiante',
      active: true
    },
    {
      id: 'solo-libro',
      username: 'solo-libro',
      password: hash,
      role: 'solo',
      active: true
    },
    {
      id: 'ajeno',
      username: 'ajeno',
      password: hash,
      role: 'empleado',
      active: true
    },
    {
      id: 'kiosk.puerta',
      username: 'kiosk.puerta',
      password: hash,
      role: 'kiosk_puerta',
      active: true,
      permissions: ['entries.create', 'access.manual_open']
    },
    {
      id: 'inactivo',
      username: 'inactivo',
      password: hash,
      role: 'panelista',
      active: false
    }
  ];
  for (const [username, role, perms, extra] of doorOnly) {
    templates[role] = perms;
    users.push({
      id: username,
      username,
      password: hash,
      role,
      active: true,
      posts: extra.posts
    });
  }
  return { users, templates };
}

function operatorsFrom(hash, templatesOverride) {
  const { users, templates } = usersOf(hash);
  return buildOperators(users, templatesOverride || templates);
}

async function api(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  }
  return { status: res.status, data };
}

function parseSse(buf) {
  const events = [];
  for (const block of String(buf).split('\n\n')) {
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    try { events.push({ event, data: JSON.parse(raw) }); } catch (_) { events.push({ event, data: raw }); }
  }
  return events;
}

function pump(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let done = false;
  const run = (async () => {
    try {
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value) buf += dec.decode(chunk.value, { stream: true });
      }
    } catch (_) { /* el abort cierra el body */ }
  })();
  return {
    text: () => buf,
    stop: async () => {
      done = true;
      try { await reader.cancel(); } catch (_) { /* ya cerrado */ }
      await run;
      return buf;
    }
  };
}

async function openLive(base, token, how) {
  const ac = new AbortController();
  const url = how === 'bearer'
    ? `${base}/api/live`
    : `${base}/api/live?token=${encodeURIComponent(token)}`;
  const res = await fetch(url, {
    signal: ac.signal,
    headers: how === 'bearer' ? { authorization: `Bearer ${token}` } : {}
  });
  return { res, ac, pump: pump(res) };
}

async function until(pred, ms) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

function accessEvent({ seq, type, decision, cardholderId, doorId, doc }) {
  return {
    seq,
    ts: Date.now(),
    doorId,
    side: decision === 'grant' ? 'in' : 'out',
    type,
    credType: 'dni',
    cardholderId,
    decision,
    reason: decision === 'grant' ? 'puerta_directa' : 'fuera_de_horario',
    payload: {
      idNumberMasked: maskIdNumber(doc),
      warnings: [],
      matched: { source: 'direct' }
    }
  };
}

describe('el vivo del hub no publica el libro a un operador de puerta', { skip: k.SKIP, timeout: 30000 }, () => {
  const dirs = [];
  let built;
  let hash;
  let tokens;
  const maskedNora = maskIdNumber(NORA_DOC);
  const maskedLeo = maskIdNumber(LEO_DOC);

  before(async () => {
    hash = bcrypt.hashSync(PASSWORD, 4);
    const hubKeys = k.generateKeyPair();
    const ctlKeys = k.generateKeyPair();
    const dir = k.tmpDir('lg-hub-live-authz-');
    dirs.push(dir);
    built = await k.buildHub({
      dir,
      cloud: null,
      hubKeys,
      controllers: [{ deviceId: 'ctl-a', publicKey: ctlKeys.publicKeyPem, url: 'http://127.0.0.1:9', doorIds: ['p1', 'p2'] }]
    });
    const doors = k.doorsBody();
    doors.doors.find((d) => d.id === 'p1').name = NORA_DOOR;
    doors.doors.find((d) => d.id === 'p2').name = LEO_DOOR;
    const operators = operatorsFrom(hash);
    const chunks = built.hub.edge.chunks;
    const doorsApplied = chunks.applyChunk('doors', doors, { version: 1, configVersion: 1 });
    const peopleApplied = chunks.applyChunk('ch-00', {
      cardholders: [
        { id: 'ch-nora', status: 'active', name: NORA_NAME },
        { id: 'ch-leo', status: 'active', name: LEO_NAME }
      ]
    }, { version: 1, configVersion: 1 });
    const opsApplied = chunks.applyChunk('operators', { operators }, { version: 1, configVersion: 1 });
    assert.equal(doorsApplied.applied, true);
    assert.equal(peopleApplied.applied, true);
    assert.equal(opsApplied.applied, true);
    assert.equal(built.hub.edge.snapshot.cardholder('ch-nora').name, NORA_NAME);
    assert.equal(built.hub.edge.snapshot.door('p1').name, NORA_DOOR);

    tokens = {};
    for (const username of ['panel', 'abre', 'monit', 'fuerza', 'anula', 'excepcion', 'crea', 'libro', 'exporta', 'cambiante']) {
      const login = await api(built.url, '/api/auth/login', {
        method: 'POST',
        body: { username, password: PASSWORD }
      });
      assert.equal(login.status, 200, username);
      tokens[username] = login.data.token;
    }
  });

  after(async () => {
    if (built) await built.hub.stop();
    dirs.forEach(k.rmDir);
  });

  it('el compilador copia al hub a quien solo tiene permiso de puerta, y no a quien solo tiene el libro', () => {
    const ops = operatorsFrom(hash);
    const byName = new Map(ops.map((op) => [op.username, op]));
    assert.deepEqual(byName.get('panel').perms, ['guard.doors.panel']);
    assert.deepEqual(byName.get('abre').perms, ['access.manual_open']);
    assert.deepEqual(byName.get('monit').perms, ['monitoring.doors.panel']);
    assert.deepEqual(byName.get('fuerza').perms, ['puertas.estanco.forzar']);
    assert.deepEqual(byName.get('anula').perms, ['access.manual_override']);
    assert.deepEqual(byName.get('excepcion').perms, ['access.exceptional_entry']);
    assert.deepEqual(byName.get('crea').perms, ['entries.create']);
    assert.ok(byName.get('panel').perms.every((p) => p !== 'entries.view' && p !== 'reports.export'));
    assert.deepEqual(byName.get('libro').perms, ['access.manual_open', 'entries.view']);
    assert.deepEqual(byName.get('exporta').perms, ['guard.doors.panel', 'reports.export']);
    assert.equal(byName.has('solo-libro'), false);
    assert.equal(byName.has('ajeno'), false);
    assert.equal(byName.has('kiosk.puerta'), false);
    assert.equal(byName.has('inactivo'), false);
    assert.equal(byName.get('panel').posts.length, 1);
    assert.ok(String(byName.get('panel').hash).startsWith('$2'));
  });

  it('niega el vivo a cada permiso de guardia sin libro y se lo deja a quien tiene libro o exportación', async () => {
    const denied = ['panel', 'abre', 'monit', 'fuerza', 'anula', 'excepcion', 'crea'];
    for (const username of denied) {
      const me = await api(built.url, '/api/auth/me', { token: tokens[username] });
      assert.equal(me.status, 200, username);
      assert.equal(me.data.user.permissions.includes('entries.view'), false, username);
      assert.equal(me.data.user.permissions.includes('reports.export'), false, username);
      const book = await api(built.url, '/api/entries', { token: tokens[username] });
      assert.equal(book.status, 403, username);
      assert.equal(JSON.stringify(book.data).includes(NORA_NAME), false);
    }

    const opened = [];
    try {
      const libro = await openLive(built.url, tokens.libro, 'query');
      const exporta = await openLive(built.url, tokens.exporta, 'bearer');
      opened.push(libro, exporta);
      assert.equal(libro.res.status, 200);
      assert.match(libro.res.headers.get('content-type') || '', /text\/event-stream/);
      assert.equal(exporta.res.status, 200);

      for (const username of denied) {
        const query = await openLive(built.url, tokens[username], 'query');
        const bearer = await openLive(built.url, tokens[username], 'bearer');
        opened.push(query, bearer);
      }

      built.hub.ingestFromController('ctl-a', {
        events: [
          accessEvent({
            seq: 11, type: 'access', decision: 'grant', cardholderId: 'ch-nora', doorId: 'p1', doc: NORA_DOC
          }),
          accessEvent({
            seq: 12, type: 'passage', decision: 'deny', cardholderId: 'ch-leo', doorId: 'p2', doc: LEO_DOC
          })
        ]
      });

      const libroSaw = await until(() => {
        const text = libro.pump.text();
        return text.includes(NORA_NAME) && text.includes(LEO_NAME) && text.includes(maskedNora) && text.includes(maskedLeo);
      }, 2000);
      const libroText = libro.pump.text();
      assert.equal(libroSaw, true, libroText.slice(0, 500));
      const exportaSaw = await until(() => exporta.pump.text().includes(NORA_NAME) && exporta.pump.text().includes(LEO_NAME), 2000);
      assert.equal(exportaSaw, true, exporta.pump.text().slice(0, 500));

      const grant = parseSse(libroText).find((ev) => ev.event === 'access' && ev.data && ev.data.decision === 'grant');
      const deny = parseSse(libroText).find((ev) => ev.event === 'access' && ev.data && ev.data.decision === 'deny');
      assert.ok(grant, libroText.slice(0, 500));
      assert.equal(grant.data.name, NORA_NAME);
      assert.equal(grant.data.idNumber, maskedNora);
      assert.equal(grant.data.doorName, NORA_DOOR);
      assert.equal(grant.data.doorId, 'p1');
      assert.equal(grant.data.accessAuthorized, true);
      assert.equal(grant.data.decision, 'grant');
      assert.ok(deny, libroText.slice(0, 500));
      assert.equal(deny.data.name, LEO_NAME);
      assert.equal(deny.data.idNumber, maskedLeo);
      assert.equal(deny.data.doorName, LEO_DOOR);
      assert.equal(deny.data.decision, 'deny');
      assert.equal(deny.data.accessAuthorized, false);
      assert.equal(libroText.includes(NORA_DOC), false);
      assert.equal(libroText.includes(LEO_DOC), false);

      for (const handle of opened) {
        if (handle === libro || handle === exporta) continue;
        if (handle.res.status === 200) {
          await until(() => {
            const text = handle.pump.text();
            return text.includes(NORA_NAME) && text.includes(maskedNora);
          }, 1000);
        }
        const text = handle.pump.text();
        const leaked = text.includes(NORA_NAME) || text.includes(LEO_NAME)
          || text.includes(maskedNora) || text.includes(maskedLeo);
        assert.equal(handle.res.status, 403, `status ${handle.res.status} leaked=${leaked} body=${text.slice(0, 240)}`);
        assert.equal(leaked, false, text.slice(0, 240));
        assert.equal((handle.res.headers.get('content-type') || '').includes('text/event-stream'), false);
      }
    } finally {
      for (const handle of opened) {
        handle.ac.abort();
        await handle.pump.stop();
      }
    }

    const libroBook = await api(built.url, '/api/entries', { token: tokens.libro });
    assert.equal(libroBook.status, 200);
    const names = (libroBook.data.entries || []).map((entry) => entry.name);
    assert.ok(names.includes(NORA_NAME), JSON.stringify(names));
    assert.ok(names.includes(LEO_NAME));
    const nora = libroBook.data.entries.find((entry) => entry.name === NORA_NAME);
    assert.equal(nora.idNumber, maskedNora);
    assert.equal(nora.doorName, NORA_DOOR);

    for (const username of denied) {
      const book = await api(built.url, '/api/entries', { token: tokens[username] });
      assert.equal(book.status, 403, username);
      assert.equal(JSON.stringify(book.data).includes(NORA_NAME), false);
    }
  });

  it('un token viejo deja de ver el vivo cuando el compilador le saca el permiso de libro', async () => {
    const meBefore = await api(built.url, '/api/auth/me', { token: tokens.cambiante });
    assert.equal(meBefore.status, 200);
    assert.equal(meBefore.data.user.permissions.includes('entries.view'), true);

    const { users, templates } = usersOf(hash);
    const nextTemplates = {
      ...templates,
      cambiante: ['access.manual_open']
    };
    const operators = buildOperators(users, nextTemplates);
    const cambiante = operators.find((op) => op.username === 'cambiante');
    assert.deepEqual(cambiante.perms, ['access.manual_open']);
    const applied = built.hub.edge.chunks.applyChunk('operators', { operators }, { version: 2, configVersion: 2 });
    assert.equal(applied.applied, true);

    const me = await api(built.url, '/api/auth/me', { token: tokens.cambiante });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.permissions.includes('entries.view'), false);
    const book = await api(built.url, '/api/entries', { token: tokens.cambiante });
    assert.equal(book.status, 403);

    const live = await openLive(built.url, tokens.cambiante, 'query');
    try {
      if (live.res.status === 200) {
        built.hub.ingestFromController('ctl-a', {
          events: [
            accessEvent({
              seq: 21, type: 'access', decision: 'grant', cardholderId: 'ch-nora', doorId: 'p1', doc: NORA_DOC
            })
          ]
        });
        await until(() => live.pump.text().includes(NORA_NAME), 1500);
      }
      const text = live.pump.text();
      assert.equal(live.res.status, 403, text.slice(0, 300));
      assert.equal(text.includes(NORA_NAME), false, text.slice(0, 300));
      assert.equal(text.includes(maskedNora), false, text.slice(0, 300));
      assert.equal((live.res.headers.get('content-type') || '').includes('text/event-stream'), false);
    } finally {
      live.ac.abort();
      await live.pump.stop();
    }
  });
});
