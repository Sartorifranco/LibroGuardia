import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch } from '../../services/api';
import HistorialPage from './HistorialPage';

jest.mock('../../services/api', () => ({
  apiFetch: jest.fn()
}));

const mockGuardUser = {
  role: 'guardia',
  permissions: ['entries.view', 'reports.export', 'entries.create', 'access.kiosk']
};

jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ authToken: 'token-test', currentUser: mockGuardUser })
}));

const mockToast = { showError: jest.fn(), showSuccess: jest.fn() };

jest.mock('../../context/ToastContext', () => ({
  useToast: () => mockToast
}));

/**
 * Payload que el historial recibe tal como lo guarda el libro:
 * nombre de un PDF417 (functions/dniParser.js + accessControl.writeAccessEntry)
 * o texto que un guardia manda en POST /api/entries.
 * Cada uno arranca con un carácter que una planilla trata como fórmula.
 */
const FORMULA_NAME = '=1+1 PEREZ';
const FORMULA_DOOR = '=PUERTA';
const FORMULA_EVENT_TIME = '=08:00';
const FORMULA_USER = '+guardia';
const FORMULA_ORIGIN = '@kiosk';
const MANUAL_NAME = '=CMD|"/c calc"!A0';
const MANUAL_ID = '@30111222';
const MANUAL_COMPANY = '+ACME';
const MANUAL_DESTINATION = '-PLANTA';
const NOVEDAD = '=HYPERLINK("http://evil.example","ver")';
const PLATE = '=ABC123';
const BRAND = '+FORD';
const VEHICLE_COMPANY = '@TRANSPORTE';
const DRIVER = '-PEREZ';
const MOBILE = '=MOVIL1';
const FLOTA_DRIVER = '+CHOFER';
const SCHEDULED = '=1+1';
const BENIGN_NAME = 'Juan Perez';

const nowIso = new Date().toISOString();

const entries = [
  {
    id: 'acc-1',
    type: 'personal',
    doorId: 'p1',
    doorName: FORMULA_DOOR,
    entrySource: FORMULA_ORIGIN,
    name: FORMULA_NAME,
    nameSnapshot: FORMULA_NAME,
    movementType: 'ingreso',
    timestamp: nowIso,
    eventTime: FORMULA_EVENT_TIME,
    registeredByUsername: FORMULA_USER
  },
  {
    id: 'man-1',
    type: 'personal',
    entrySource: 'manual',
    name: MANUAL_NAME,
    idNumber: MANUAL_ID,
    company: MANUAL_COMPANY,
    destination: MANUAL_DESTINATION,
    movementType: 'ingreso',
    timestamp: nowIso,
    eventTime: '08:15',
    registeredByUsername: 'guardia'
  },
  {
    id: 'benign-1',
    type: 'personal',
    entrySource: 'manual',
    name: BENIGN_NAME,
    idNumber: '30111222',
    company: 'ACME',
    destination: 'Oficinas',
    movementType: 'egreso',
    timestamp: nowIso,
    eventTime: '18:00',
    registeredByUsername: 'guardia'
  },
  {
    id: 'nov-1',
    type: 'novedad',
    description: NOVEDAD,
    timestamp: nowIso,
    eventTime: '09:00',
    registeredByUsername: 'guardia'
  },
  {
    id: 'veh-1',
    type: 'vehiculo',
    movementType: 'ingreso',
    plate: PLATE,
    brand: BRAND,
    company: VEHICLE_COMPANY,
    driver: DRIVER,
    timestamp: nowIso,
    eventTime: '10:00',
    registeredByUsername: 'guardia'
  },
  {
    id: 'flo-1',
    type: 'flota',
    movementType: 'ingreso',
    mobile: MOBILE,
    flotaDriver: FLOTA_DRIVER,
    scheduledTime: SCHEDULED,
    actualTime: '2026-12-05T08:05:00',
    timestamp: nowIso,
    eventTime: '08:05',
    registeredByUsername: 'guardia'
  }
];

const capturedBlobs = [];

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const source = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function dataCells(csv) {
  return parseCsv(csv).slice(1).flat();
}

/** La celda tiene que seguir mostrando el texto, pero como texto: apóstrofo adelante. */
function expectFormulaNeutralized(csv, payload) {
  const cells = dataCells(csv);
  const hit = cells.find((value) => value === payload || value === `'${payload}`);
  expect(hit).toBe(`'${payload}`);
}

async function blobText(blob) {
  if (blob && typeof blob.text === 'function') return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

async function exportSection(sectionLabel, visibleText) {
  fireEvent.click(screen.getByRole('tab', { name: sectionLabel }));
  expect((await screen.findAllByText(visibleText)).length).toBeGreaterThan(0);
  const button = screen.getByRole('button', { name: /CSV/ });
  await waitFor(() => expect(button).not.toBeDisabled());
  capturedBlobs.length = 0;
  fireEvent.click(button);
  await waitFor(() => expect(capturedBlobs.length).toBeGreaterThan(0));
  return blobText(capturedBlobs[0]);
}

describe('exportación CSV del historial', () => {
  beforeEach(() => {
    capturedBlobs.length = 0;
    global.URL.createObjectURL = jest.fn((blob) => {
      capturedBlobs.push(blob);
      return 'blob:historial-test';
    });
    global.URL.revokeObjectURL = jest.fn();
    HTMLAnchorElement.prototype.click = jest.fn();

    apiFetch.mockImplementation((path) => {
      if (String(path).startsWith('/guard/door-names')) {
        return Promise.resolve({ doors: [{ id: 'p1', name: 'Molinete' }] });
      }
      if (String(path).startsWith('/entries')) {
        return Promise.resolve({
          entries,
          page: { hasMore: false, nextCursor: null }
        });
      }
      return Promise.resolve({});
    });
  });

  it('neutraliza el nombre leído del código de barras y el resto de las celdas de accesos', async () => {
    render(<HistorialPage />);
    const csv = await exportSection('Accesos por puerta', FORMULA_NAME);
    expectFormulaNeutralized(csv, FORMULA_NAME);
    expectFormulaNeutralized(csv, FORMULA_DOOR);
    expectFormulaNeutralized(csv, FORMULA_EVENT_TIME);
    expectFormulaNeutralized(csv, FORMULA_USER);
    expectFormulaNeutralized(csv, FORMULA_ORIGIN);
  });

  it('neutraliza nombre, documento, empresa y destino cargados a mano', async () => {
    render(<HistorialPage />);
    const csv = await exportSection('Personal (manual)', MANUAL_NAME);
    expectFormulaNeutralized(csv, MANUAL_NAME);
    expectFormulaNeutralized(csv, MANUAL_ID);
    expectFormulaNeutralized(csv, MANUAL_COMPANY);
    expectFormulaNeutralized(csv, MANUAL_DESTINATION);
    expect(dataCells(csv)).toContain(BENIGN_NAME);
  });

  it('neutraliza la descripción de una novedad, incluidas las comillas internas', async () => {
    render(<HistorialPage />);
    const csv = await exportSection('Novedades', NOVEDAD);
    expectFormulaNeutralized(csv, NOVEDAD);
  });

  it('neutraliza patente, marca, empresa y conductor de vehículos', async () => {
    render(<HistorialPage />);
    const csv = await exportSection('Vehículos', PLATE);
    expectFormulaNeutralized(csv, PLATE);
    expectFormulaNeutralized(csv, BRAND);
    expectFormulaNeutralized(csv, VEHICLE_COMPANY);
    expectFormulaNeutralized(csv, DRIVER);
  });

  it('neutraliza móvil, chofer y hora programada de flota cuando no es una fecha', async () => {
    render(<HistorialPage />);
    const csv = await exportSection('Flota', MOBILE);
    expectFormulaNeutralized(csv, MOBILE);
    expectFormulaNeutralized(csv, FLOTA_DRIVER);
    expectFormulaNeutralized(csv, SCHEDULED);
  });
});
