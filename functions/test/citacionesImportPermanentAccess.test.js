/**
 * La planilla de citaciones no puede crear un ingreso permanente.
 *
 * Estos tests fallan mientras el importador trate el texto del puesto o del
 * contrato (o cualquier columna de la planilla) como tipo de autorización.
 * Tienen que pasar cuando cada fila quede como citación de un solo día y un
 * archivo posterior, aunque cambie de nombre, dé de baja lo importado antes.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupHarness, startRouters } = require('./helpers/routeHarness');
const { getArgentinaDateString } = require('../lib/normalize');

const BRIDGE_SECRET = 'bridge-test-secret';
const DOOR_ID = 'puerta-molinete';
const CITED_DNI = '30111222';
// Un número pelado de 6–16 hex se lee como credencial, no como DNI.
const CITED_SCAN = `DNI ${CITED_DNI}`;
const CITATION_DAY = '2026-07-16';
const NEXT_FILE_DAY = '2026-07-17';

const doorsSettings = () => ({
  doorsConfig: {
    defaultDoorId: DOOR_ID,
    doors: [
      {
        id: DOOR_ID,
        name: 'Molinete',
        relayMode: 'local',
        autoOpenOnAuth: true,
        authMethods: ['dni'],
        readers: [{ id: 'INGRESO_P1', direction: 'ingreso' }],
        readerIds: ['INGRESO_P1'],
        pulseSeconds: 3,
        device: { driver: 'sr201', host: '192.168.0.38', channel: 1, port: 6722 }
      }
    ]
  },
  accessControl: {
    enabled: true,
    triggerOn: 'ingreso',
    pulseMode: 'timed',
    pulseSeconds: 3,
    host: '',
    bridgeUrl: ''
  },
  citacionesBridge: {
    enabled: true,
    bridgeSecret: BRIDGE_SECRET
  }
});

const citedPerson = () => ({
  dni: CITED_DNI,
  dniNormalized: CITED_DNI,
  idNumber: CITED_DNI,
  idNumberNormalized: CITED_DNI,
  nombre: 'Perez Juan',
  name: 'Perez Juan',
  legajo: '2794',
  legajoNormalized: '2794',
  active: true,
  allowedDoorIds: [DOOR_ID],
  origen: 'manual'
});

const otherCitedPerson = () => ({
  dni: '28999000',
  dniNormalized: '28999000',
  nombre: 'Lopez Ana',
  name: 'Lopez Ana',
  legajo: '2664',
  legajoNormalized: '2664',
  active: true,
  allowedDoorIds: [],
  origen: 'manual'
});

const staffWithManualPermanent = () => ({
  dni: '27888000',
  dniNormalized: '27888000',
  nombre: 'Garcia Luis',
  name: 'Garcia Luis',
  legajo: '1001',
  legajoNormalized: '1001',
  active: true,
  allowedDoorIds: [DOOR_ID],
  origen: 'manual'
});

const plainRecord = (record) => {
  const copy = { ...record };
  delete copy.updatedAt;
  return copy;
};

const transportLine = (legajo, name, puesto, fecha) =>
  `${legajo},"${name}","Transporte","${puesto}","${fecha}","0800"`;

const assertDayBoundedCitation = (record, startDate) => {
  assert.equal(record.type, 'citacion');
  assert.equal(record.startDate, startDate);
  assert.equal(record.endDate, startDate);
  assert.equal(record.appointmentDate, startDate);
  assert.notEqual(record.type, 'permanent');
  assert.ok(record.endDate);
};

describe('citación importada no deja acceso permanente', { concurrency: false }, () => {
describe('importación de citaciones: el puesto no otorga acceso permanente', () => {
  let parseImportRows;

  before(() => {
    setupHarness();
    ({ parseImportRows } = require('../citacionesImport'));
  });

  const cases = [
    {
      name: 'columna tarcon__des (puesto/contrato del transporte)',
      row: {
        per__des: 'Perez Juan',
        per__cod: '2794',
        sector__des: 'Transporte',
        tarcon__des: 'Permanente',
        diacitacioningreso: CITATION_DAY,
        horacitacioningreso: '08:00'
      }
    },
    {
      name: 'línea CSV de transporte con puesto Permanente',
      row: { _transportCsv: transportLine('2794', 'Perez Juan', 'Permanente', '16/07/2026') }
    },
    {
      name: 'puesto Contrato permanente dentro de la línea CSV',
      row: { _transportCsv: transportLine('2794', 'Perez Juan', 'Contrato permanente', '16/07/2026') }
    },
    {
      name: 'columna tipo de la misma planilla',
      row: {
        nombre: 'Perez Juan',
        legajo: '2794',
        tipo: 'permanente',
        fecha: CITATION_DAY
      }
    },
    {
      name: 'columna categoria con la palabra perman',
      row: {
        nombre: 'Perez Juan',
        legajo: '2794',
        categoria: 'personal permanente',
        fecha: CITATION_DAY
      }
    }
  ];

  for (const item of cases) {
    it(`guarda citación de un día: ${item.name}`, () => {
      const { parsed, errors } = parseImportRows([item.row], {
        type: 'citacion',
        sourceFile: `Citaciones_${CITATION_DAY.replace(/-/g, '_')}.csv`
      });
      assert.equal(errors.length, 0);
      assert.equal(parsed.length, 1);
      assertDayBoundedCitation(parsed[0], CITATION_DAY);
    });
  }

  it('un puesto que no dice permanente sigue siendo citación del día', () => {
    const { parsed, errors } = parseImportRows([{
      per__des: 'Perez Juan',
      per__cod: '2794',
      tarcon__des: 'Custodio',
      diacitacioningreso: CITATION_DAY
    }], { type: 'citacion' });
    assert.equal(errors.length, 0);
    assertDayBoundedCitation(parsed[0], CITATION_DAY);
  });
});

describe('kiosk: una citación importada no abre la puerta otro día', () => {
  it('el molinete no se habilita un día posterior para quien solo venía citado', async () => {
    const today = getArgentinaDateString(new Date());
    assert.ok(today > CITATION_DAY, `el reloj del test (${today}) tiene que ser posterior a ${CITATION_DAY}`);

    const mem = setupHarness({
      initial: {
        settings: doorsSettings(),
        people: { 'p-cited': citedPerson() }
      }
    });
    const { parseImportRows } = require('../citacionesImport');
    const { parsed, errors } = parseImportRows([{
      _transportCsv: transportLine('2794', 'Perez Juan', 'Permanente', '16/07/2026')
    }], {
      type: 'citacion',
      sourceFile: 'Citaciones_2026_07_16.csv'
    });
    assert.equal(errors.length, 0);
    assert.equal(parsed.length, 1);

    mem.setDoc('authorizations', 'auth-importada', {
      ...plainRecord(parsed[0]),
      personId: 'p-cited',
      active: true,
      source: 'import',
      importSource: 'Citaciones_2026_07_16.csv'
    });

    const { processKioskScan } = require('../accessControl');
    const scan = await processKioskScan({
      rawData: CITED_SCAN,
      username: 'kiosk',
      doorId: DOOR_ID,
      readerId: 'INGRESO_P1'
    });

    assert.equal(scan.authorized, false);
    assert.equal(scan.relayTriggered, false);
    assert.equal(scan.localRelay, null);
  });

  it('el mismo día de la citación el molinete sí se habilita', async () => {
    const today = getArgentinaDateString(new Date());
    const [year, month, day] = today.split('-');
    const fechaPlanilla = `${day}/${month}/${year}`;

    const mem = setupHarness({
      initial: {
        settings: doorsSettings(),
        people: { 'p-cited': citedPerson() }
      }
    });
    const { parseImportRows } = require('../citacionesImport');
    const { parsed, errors } = parseImportRows([{
      _transportCsv: transportLine('2794', 'Perez Juan', 'Permanente', fechaPlanilla)
    }], {
      type: 'citacion',
      sourceFile: `Citaciones_${today.replace(/-/g, '_')}.csv`
    });
    assert.equal(errors.length, 0);
    mem.setDoc('authorizations', 'auth-hoy', {
      ...plainRecord(parsed[0]),
      personId: 'p-cited',
      active: true,
      source: 'import'
    });

    const { processKioskScan } = require('../accessControl');
    const scan = await processKioskScan({
      rawData: CITED_SCAN,
      username: 'kiosk',
      doorId: DOOR_ID,
      readerId: 'INGRESO_P1'
    });

    assert.equal(scan.authorized, true);
    assert.equal(scan.authorizationType, 'citacion');
    assert.ok(scan.localRelay, 'la puerta asignada al perfil se habilita el día citado');
  });
});

describe('puente de citaciones: otro archivo no deja vigente lo anterior', () => {
  let server;

  after(async () => {
    if (server) await server.close();
  });

  const activeAuths = async (mem) => {
    const snap = await mem.db.collection('authorizations').get();
    return snap.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      .filter((row) => row.active !== false);
  };

  it('el sync del puente guarda la fila como citación de ese día', async () => {
    const mem = setupHarness({
      initial: {
        settings: doorsSettings(),
        people: {
          'p-cited': citedPerson(),
          'p-other': otherCitedPerson(),
          'p-staff': staffWithManualPermanent()
        },
        authorizations: {
          'auth-manual': {
            type: 'permanent',
            name: 'Garcia Luis',
            idNumber: '27888000',
            idNumberNormalized: '27888000',
            legajo: '1001',
            legajoNormalized: '1001',
            personId: 'p-staff',
            startDate: '2020-01-01',
            endDate: null,
            active: true,
            source: 'manual',
            importBatchId: null
          }
        }
      }
    });
    server = await startRouters(['routes/authorizations.js']);

    const first = await server.request('POST', '/api/bridge/citaciones/sync', {
      token: BRIDGE_SECRET,
      body: {
        sourceFile: 'Citaciones_2026_07_16.csv',
        data: [{ _transportCsv: transportLine('2794', 'Perez Juan', 'Permanente', '16/07/2026') }]
      }
    });
    assert.equal(first.status, 200, first.text);
    assert.ok((first.body.created || 0) + (first.body.updated || 0) >= 1, first.text);

    const afterFirst = await activeAuths(mem);
    const imported = afterFirst.filter((row) => row.personId === 'p-cited');
    assert.equal(imported.length, 1);
    assertDayBoundedCitation(imported[0], CITATION_DAY);
  });

  it('un archivo con otro nombre da de baja la importación anterior y no toca una permanente manual', async () => {
    const mem = setupHarness({
      initial: {
        settings: doorsSettings(),
        people: {
          'p-cited': citedPerson(),
          'p-other': otherCitedPerson(),
          'p-staff': staffWithManualPermanent()
        },
        authorizations: {
          'auth-manual': {
            type: 'permanent',
            name: 'Garcia Luis',
            idNumber: '27888000',
            idNumberNormalized: '27888000',
            legajo: '1001',
            legajoNormalized: '1001',
            personId: 'p-staff',
            startDate: '2020-01-01',
            endDate: null,
            active: true,
            source: 'manual',
            importBatchId: null
          }
        }
      }
    });
    if (server) await server.close();
    server = await startRouters(['routes/authorizations.js']);

    const first = await server.request('POST', '/api/bridge/citaciones/sync', {
      token: BRIDGE_SECRET,
      body: {
        sourceFile: 'Citaciones_2026_07_16.csv',
        data: [{ _transportCsv: transportLine('2794', 'Perez Juan', 'Permanente', '16/07/2026') }]
      }
    });
    assert.equal(first.status, 200, first.text);

    const second = await server.request('POST', '/api/bridge/citaciones/sync', {
      token: BRIDGE_SECRET,
      body: {
        sourceFile: 'Citaciones_2026_07_17.csv',
        data: [{ _transportCsv: transportLine('2664', 'Lopez Ana', 'Chofer', '17/07/2026') }]
      }
    });
    assert.equal(second.status, 200, second.text);

    const afterSecond = await activeAuths(mem);
    const stillCited = afterSecond.filter((row) => row.personId === 'p-cited');
    assert.equal(stillCited.length, 0, 'la citación del archivo anterior sigue activa');

    const manual = afterSecond.filter((row) => row.personId === 'p-staff');
    assert.equal(manual.length, 1);
    assert.equal(manual[0].type, 'permanent');
    assert.equal(manual[0].source, 'manual');

    const nextDay = afterSecond.filter((row) => row.personId === 'p-other');
    assert.equal(nextDay.length, 1);
    assertDayBoundedCitation(nextDay[0], NEXT_FILE_DAY);
  });
});
});
