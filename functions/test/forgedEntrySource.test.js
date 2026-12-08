/**
 * El alta manual del libro no debe copiar el origen que manda el cliente.
 * Fuentes de lector (kiosk, molinete, reader, edge) hacen que el historial
 * archive la fila como acceso por puerta. Estas pruebas fallan mientras
 * el servidor guarde ese origen, y pasan cuando la ruta deja el origen en
 * manual y el camino del lector sigue poniéndolo él.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');
const { getArgentinaDateString } = require('../lib/normalize');

const READER_SOURCES = ['kiosk', 'molinete', 'reader', 'edge', 'KIOSK', 'Molinete', 'Reader', 'EDGE'];

const user = (role, extra = {}) => ({
  username: extra.username || role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  ...extra
});

const tokenFor = (id, role) => signTestToken({ id, role, username: id });

const personalBody = (idNumber, entrySource) => ({
  type: 'personal',
  movementType: 'ingreso',
  name: 'Ana Fuente',
  idNumber,
  company: 'Transporte',
  destination: 'Bóveda',
  ...(entrySource === undefined ? {} : { entrySource })
});

async function loadHistorialSections() {
  const utilsDir = path.resolve(
    __dirname,
    '../../frontend-libro-guardia/src/utils'
  );
  const entryDisplay = fs.readFileSync(path.join(utilsDir, 'entryDisplay.js'), 'utf8');
  const sectionsPath = path.join(utilsDir, 'historialSections.js');
  const sectionsRaw = fs.readFileSync(sectionsPath, 'utf8');
  const importLine = "import { isGpsFleetEntry } from './entryDisplay';";
  if (!sectionsRaw.includes(importLine)) {
    throw new Error(`No está el import esperado en ${sectionsPath}`);
  }
  if (!/export const isDoorAccessEntry/.test(sectionsRaw)) {
    throw new Error(`No está isDoorAccessEntry en ${sectionsPath}`);
  }
  const bundled = `${entryDisplay}\n${sectionsRaw.replace(importLine, '')}\n`;
  return import(`data:text/javascript,${encodeURIComponent(bundled)}`);
}

async function rows(db, name) {
  const snap = await db.collection(name).get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

describe('Origen de la carga manual no lo elige el cliente', { concurrency: false }, () => {
  let mem;
  let srv;
  let historial;

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    historial = await loadHistorialSections();
    mem = setupHarness({
      initial: {
        roles: defaultRoleDocs({
          lector_puesto: ['access.kiosk']
        }),
        users: {
          monitoreo: user('monitoreo', { username: 'monitoreo' }),
          guardia: user('guardia', { username: 'guardia' }),
          empleado: user('empleado-visitas', { username: 'empleado' }),
          lector: user('lector_puesto', { username: 'lector' })
        }
      }
    });
    srv = await startRouters(['routes/entries.js', 'routes/access.js']);
  });

  after(async () => {
    await srv.close();
  });

  const section = (id) => historial.HISTORIAL_SECTIONS.find((item) => item.id === id);

  const assertManualBookRow = (entry, label) => {
    assert.equal(entry.entrySource, 'manual', label);
    assert.equal(entry.doorId, undefined, `${label}: la carga manual no lleva puerta`);
    assert.equal(section('accesos').match(entry), false, `${label}: no es acceso por puerta`);
    assert.equal(section('personal_manual').match(entry), true, `${label}: queda en personal manual`);
    assert.equal(historial.resolveDoorEntryOrigin(entry), 'manual', label);
    assert.equal(historial.isDoorAccessEntry(entry), false, label);
    assert.equal(historial.isManualPersonalEntry(entry), true, label);
  };

  it('el clasificador sigue tomando un lector real como acceso por puerta', () => {
    assert.equal(
      historial.isDoorAccessEntry({ type: 'personal', entrySource: 'kiosk' }),
      true
    );
    assert.equal(
      historial.isDoorAccessEntry({ type: 'personal', entrySource: 'manual' }),
      false
    );
    for (const source of ['kiosk', 'molinete', 'reader', 'edge']) {
      assert.equal(
        historial.resolveDoorEntryOrigin({ type: 'personal', entrySource: source }),
        source === 'edge' ? 'edge' : 'kiosk',
        source
      );
    }
  });

  it('monitoreo puede anotar el libro y no opera un lector', () => {
    const role = mem.getDoc('roles', 'monitoreo');
    assert.equal(role.permissions.includes('entries.create'), true);
    assert.equal(role.permissions.includes('entries.view'), true);
    assert.equal(role.permissions.includes('reports.export'), true);
    assert.equal(role.permissions.includes('access.kiosk'), false);
  });

  for (const source of [...READER_SOURCES, ['kiosk']]) {
    const label = Array.isArray(source) ? `array:${source.join(',')}` : String(source);
    it(`POST /api/entries de monitoreo con origen ${label} queda manual`, async () => {
      const idNumber = `30${label.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
      const res = await srv.request('POST', '/api/entries', {
        token: tokenFor('monitoreo', 'monitoreo'),
        body: personalBody(idNumber, source)
      });
      assert.equal(res.status, 201, res.text);
      assert.equal(res.body.entry.entrySource, 'manual');

      const stored = (await rows(mem.db, 'entries')).filter((row) => row.idNumber === idNumber);
      assert.equal(stored.length, 1);
      assertManualBookRow(stored[0], label);

      const today = getArgentinaDateString();
      const listed = await srv.request(
        'GET',
        `/api/entries?startDate=${today}&endDate=${today}&type=personal&limit=200`,
        { token: tokenFor('monitoreo', 'monitoreo') }
      );
      assert.equal(listed.status, 200, listed.text);
      const fromBook = (listed.body.entries || []).filter((row) => row.idNumber === idNumber);
      assert.equal(fromBook.length, 1, 'el historial lee esta fila por GET /api/entries');
      assertManualBookRow(fromBook[0], `${label} listado`);

      const events = (await rows(mem.db, 'accessEvents')).filter((row) => row.idNumber === idNumber);
      assert.ok(events.length >= 1, `${label}: la decisión de acceso también queda anotada`);
      for (const event of events) {
        assert.equal(event.entrySource, 'manual', `${label} accessEvents`);
      }
    });
  }

  it('sin origen, o con origen manual, el alta sigue siendo manual', async () => {
    for (const source of [undefined, 'manual', '']) {
      const idNumber = `311${source === undefined ? 'none' : source || 'empty'}`;
      const res = await srv.request('POST', '/api/entries', {
        token: tokenFor('monitoreo', 'monitoreo'),
        body: personalBody(idNumber, source)
      });
      assert.equal(res.status, 201, res.text);
      const stored = (await rows(mem.db, 'entries')).find((row) => row.idNumber === idNumber);
      assertManualBookRow(stored, String(source));
    }
  });

  it('quien no puede anotar el libro no crea la fila', async () => {
    const idNumber = '32000001';
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('empleado', 'empleado-visitas'),
      body: personalBody(idNumber, 'kiosk')
    });
    assert.equal(res.status, 403, res.text);
    const stored = (await rows(mem.db, 'entries')).filter((row) => row.idNumber === idNumber);
    assert.equal(stored.length, 0);
  });

  it('guardia en la carga manual tampoco elige origen de lector', async () => {
    const idNumber = '33000001';
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('guardia', 'guardia'),
      body: personalBody(idNumber, 'edge')
    });
    assert.equal(res.status, 201, res.text);
    const stored = (await rows(mem.db, 'entries')).find((row) => row.idNumber === idNumber);
    assertManualBookRow(stored, 'guardia');
    const events = (await rows(mem.db, 'accessEvents')).filter((row) => row.idNumber === idNumber);
    assert.ok(events.length >= 1);
    for (const event of events) assert.equal(event.entrySource, 'manual');
  });

  it('el ingreso de emergencia por la misma ruta tampoco copia el origen', async () => {
    const idNumber = '34000001';
    const res = await srv.request('POST', '/api/entries', {
      token: tokenFor('guardia', 'guardia'),
      body: {
        ...personalBody(idNumber, 'reader'),
        reasonCode: 'medico',
        reasonText: 'necesita entrar ya',
        doorId: 'puerta-ajena'
      }
    });
    assert.equal(res.status, 201, res.text);
    const stored = (await rows(mem.db, 'entries')).find((row) => row.idNumber === idNumber);
    assertManualBookRow(stored, 'emergencia');
    const events = (await rows(mem.db, 'accessEvents')).filter((row) => row.entryId === stored.id);
    assert.ok(events.length >= 1);
    for (const event of events) assert.equal(event.entrySource, 'manual');
  });

  it('validar sin permiso de lector no deja un paso de molinete', async () => {
    for (const channel of ['molinete', undefined]) {
      const dni = channel ? '35000001' : '35000002';
      const body = {
        dni,
        nombre: 'Luis',
        apellido: 'Molinete',
        tipoMovimiento: 'ingreso'
      };
      if (channel) body.channel = channel;
      const res = await srv.request('POST', '/api/access/validar', {
        token: tokenFor('monitoreo', 'monitoreo'),
        body
      });
      assert.equal(res.status, 200, res.text);
      const stored = (await rows(mem.db, 'entries')).filter((row) => (
        row.dniSnapshot === dni || row.idNumber === dni
      ));
      assert.equal(stored.length, 1, channel || 'default');
      assertManualBookRow(stored[0], `validar ${channel || 'default'}`);
    }
  });

  it('validar de un puesto con access.kiosk sigue anotando el molinete', async () => {
    const dni = '36000001';
    const res = await srv.request('POST', '/api/access/validar', {
      token: tokenFor('lector', 'lector_puesto'),
      body: {
        dni,
        nombre: 'Puesto',
        apellido: 'Lector',
        tipoMovimiento: 'ingreso',
        channel: 'molinete'
      }
    });
    assert.equal(res.status, 200, res.text);
    const stored = (await rows(mem.db, 'entries')).filter((row) => (
      row.dniSnapshot === dni || row.idNumber === dni
    ));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].entrySource, 'kiosk');
    assert.equal(historial.isDoorAccessEntry(stored[0]), true);
  });
});
