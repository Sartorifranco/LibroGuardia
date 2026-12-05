/**
 * Arma CSV para abrir en planillas (Excel, LibreOffice, Google Sheets).
 *
 * Una celda que arranca con = + - @ (o sus variantes de ancho completo, o con
 * espacios/controles antes) la planilla la puede ejecutar como fórmula. Esas
 * celdas llevan un apóstrofo adelante para que se lean como texto.
 */
// eslint-disable-next-line no-control-regex
const FORMULA_START = /^[\s\u0000-\u001f\u00a0\u3000\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/;
const CONTROL_START = /^[\t\r\n]/;

export function neutralizeSpreadsheetFormula(value) {
  const text = String(value);
  if (FORMULA_START.test(text) || CONTROL_START.test(text)) return `'${text}`;
  return text;
}

export function toCsvCell(value) {
  return `"${neutralizeSpreadsheetFormula(value).replace(/"/g, '""')}"`;
}

export function buildCsv(headers, rows) {
  return [
    headers.map(toCsvCell).join(','),
    ...rows.map((row) => row.map(toCsvCell).join(','))
  ].join('\n');
}
