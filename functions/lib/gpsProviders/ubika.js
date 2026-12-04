/**
 * Proveedor GPS UBIKA (API estilo Traccar: /api/devices + /api/positions).
 * Auth: Bearer token. Env: UBIKA_API_URL, UBIKA_API_TOKEN.
 *
 * El token solo viaja por https a un host autorizado: el de DEFAULT_UBIKA_URL
 * o el de UBIKA_API_URL (lo define quien despliega, no se edita desde la app).
 */

const { joinDevicesAndPositions } = require('./traccarLike');

const DEFAULT_UBIKA_URL = 'https://ubika.rastreo.com.ar';
const API_KEY_MASK = '********';
const URL_NOT_ALLOWED_MESSAGE = 'La URL del proveedor GPS no está autorizada. Tiene que empezar con https:// y ser la del proveedor.';

const urlNotAllowedError = () => Object.assign(new Error(URL_NOT_ALLOWED_MESSAGE), { status: 400 });

/** Interpreta una URL https sin usuario, clave, puerto, query ni fragmento. No mira la lista. */
const parseHttpsBase = (raw) => {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || /[\s\u0000-\u001f\u007f\\]/.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch (_err) {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password || url.port || url.search || url.hash) return null;
  const hostname = url.hostname.toLowerCase();
  if (!hostname) return null;
  return {
    hostname,
    base: `https://${hostname}${url.pathname.replace(/\/+$/, '')}`
  };
};

const allowedHostnames = () => {
  const hosts = new Set([parseHttpsBase(DEFAULT_UBIKA_URL).hostname]);
  const fromEnv = parseHttpsBase(process.env.UBIKA_API_URL || '');
  if (fromEnv) hosts.add(fromEnv.hostname);
  return hosts;
};

/** { hostname, base } si la URL es https y su host está autorizado; si no, null. */
const parseApiUrl = (raw) => {
  const parsed = parseHttpsBase(raw);
  if (!parsed || !allowedHostnames().has(parsed.hostname)) return null;
  return parsed;
};

const resolveApiKey = (key) => ((key && key !== API_KEY_MASK)
  ? key
  : (process.env.UBIKA_API_TOKEN || ''));

const resolveCredentials = (config = {}) => {
  const apiKey = resolveApiKey(config.apiKey);
  const rawUrl = config.apiUrl || process.env.UBIKA_API_URL || DEFAULT_UBIKA_URL;
  const target = parseApiUrl(rawUrl);
  return {
    apiUrl: target ? target.base : String(rawUrl).trim().replace(/\/$/, ''),
    apiUrlAllowed: Boolean(target),
    apiKey
  };
};

const isConfigured = (config = {}) => Boolean(resolveCredentials(config).apiKey);

const missingConfigMessage = 'Configure el token de API UBIKA';

/** `target` es el resultado de parseApiUrl; la URL que va a fetch se vuelve a comprobar. */
const ubikaFetchJson = async (target, path, apiKey) => {
  const url = new URL(`${target.base}${path}`);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || url.hostname.toLowerCase() !== target.hostname
    || !allowedHostnames().has(url.hostname.toLowerCase())) {
    throw urlNotAllowedError();
  }
  const response = await fetch(url.href, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.message || payload.error || `HTTP ${response.status}`;
    throw new Error(`UBIKA ${message}`);
  }
  return payload;
};

/** Lee apiUrl y apiKey una sola vez y devuelve el destino ya validado. */
const requireTarget = (config = {}) => {
  const apiKey = resolveApiKey(config.apiKey);
  if (!apiKey) {
    throw new Error('Falta token de API UBIKA');
  }
  const target = parseApiUrl(config.apiUrl || process.env.UBIKA_API_URL || DEFAULT_UBIKA_URL);
  if (!target) throw urlNotAllowedError();
  return { target, apiKey };
};

const fetchDevices = async (config = {}) => {
  const { target, apiKey } = requireTarget(config);
  const payload = await ubikaFetchJson(target, '/api/devices', apiKey);
  return Array.isArray(payload) ? payload : [];
};

const fetchPositions = async (config = {}) => {
  const { target, apiKey } = requireTarget(config);
  const payload = await ubikaFetchJson(target, '/api/positions', apiKey);
  return Array.isArray(payload) ? payload : [];
};

const fetchFleet = async (config = {}) => {
  const [devices, positions] = await Promise.all([
    fetchDevices(config),
    fetchPositions(config)
  ]);
  return joinDevicesAndPositions(devices, positions);
};

module.exports = {
  id: 'ubika',
  displayName: 'UBIKA',
  DEFAULT_UBIKA_URL,
  URL_NOT_ALLOWED_MESSAGE,
  parseApiUrl,
  resolveCredentials,
  isConfigured,
  missingConfigMessage,
  fetchDevices,
  fetchPositions,
  fetchFleet
};
