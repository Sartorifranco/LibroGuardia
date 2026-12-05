/**
 * Cliente HTTP centralizado para Firebase Cloud Functions.
 * Agrega Authorization, normaliza errores y maneja sesión expirada.
 */

export const API_BASE_URL = process.env.REACT_APP_API_BASE_URL || '/api';

/**
 * Marca de sesión del hub de planta: la sesión real es una cookie HttpOnly que el navegador
 * manda solo. Se guarda en lugar del token para saber que hay sesión, y nunca va como Bearer.
 */
export const COOKIE_SESSION = 'cookie-session';

export const SESSION_EXPIRED_MESSAGE = 'Tu sesión expiró. Iniciá sesión de nuevo.';
export const FORBIDDEN_MESSAGE = 'No tenés permiso para hacer esto.';
export const NETWORK_ERROR_MESSAGE = 'No se pudo conectar con el servidor. Revisá tu conexión a internet.';
export const GENERIC_ERROR_MESSAGE = 'Ocurrió un error inesperado. Intentá de nuevo o avisá a soporte.';

let sessionExpiredHandler = null;
let sessionExpiryNotified = false;

/**
 * Registra el handler de sesión expirada (logout + toast).
 * Llamar desde AuthProvider / Toast al montar.
 */
export function setSessionExpiredHandler(handler) {
  sessionExpiredHandler = typeof handler === 'function' ? handler : null;
}

export function resetSessionExpiryFlag() {
  sessionExpiryNotified = false;
}

const isLoginPath = (path = '') => {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return normalized === '/auth/login' || normalized.startsWith('/auth/login?');
};

const resolveToken = (explicitToken) => {
  if (explicitToken === null) return null; // caller opts out
  if (typeof explicitToken === 'string' && explicitToken.length) return explicitToken;
  if (explicitToken === undefined) {
    try {
      return localStorage.getItem('authToken');
    } catch {
      return null;
    }
  }
  return null;
};

const buildErrorMessage = (data, status) => {
  if (data && typeof data.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }
  if (data && typeof data.error === 'string' && data.error.trim()) {
    // Preferir message; si solo hay error técnico corto, usarlo
    const errText = data.error.trim();
    if (errText.length < 200 && !/^Error:/i.test(errText)) return errText;
  }
  return GENERIC_ERROR_MESSAGE;
};

const parseBody = async (response) => {
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }
  const text = await response.text().catch(() => '');
  return text ? { message: null, _raw: text } : null;
};

const triggerSessionExpired = () => {
  try {
    localStorage.removeItem('authToken');
  } catch {
    // ignore
  }
  if (!sessionExpiryNotified) {
    sessionExpiryNotified = true;
    sessionExpiredHandler?.(SESSION_EXPIRED_MESSAGE);
  } else {
    sessionExpiredHandler?.(null); // logout sin re-toast
  }
};

/**
 * @param {string} path - Ruta relativa (ej. '/auth/login')
 * @param {{
 *   method?: string,
 *   token?: string|null,
 *   body?: any,
 *   headers?: Record<string,string>,
 *   allowForbidden?: boolean,
 *   skipSessionExpiry?: boolean
 * }} options
 * - token: string usa ese Bearer; undefined → localStorage; null → sin Authorization
 * - allowForbidden: se mantiene por compatibilidad. Un 403 nunca cierra sesión
 *   (permiso denegado). El llamador sigue recibiendo el error para mostrarlo o ignorarlo.
 * - skipSessionExpiry: no forzar logout (p.ej. login con clave incorrecta)
 */
async function requestApi(path, options = {}) {
  const {
    method = 'GET',
    token: tokenOption,
    body,
    headers: extraHeaders = {},
    allowForbidden = false,
    skipSessionExpiry = false
  } = options;

  const normalized = path.startsWith('/') ? path : `/${path}`;
  const headers = { ...extraHeaders };
  const token = resolveToken(tokenOption);

  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  if (body !== undefined && !isFormData && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (token && token !== COOKIE_SESSION) {
    headers.Authorization = `Bearer ${token}`;
  }
  // Evitar HTML cacheado del SPA cuando /api/** quedó mal rewriteado en Hosting.
  if (!headers['Cache-Control']) headers['Cache-Control'] = 'no-cache';
  if (!headers.Pragma) headers.Pragma = 'no-cache';

  let response;
  try {
    response = await fetch(`${API_BASE_URL}${normalized}`, {
      method,
      headers,
      cache: 'no-store',
      body: body === undefined
        ? undefined
        : (isFormData || typeof body === 'string' ? body : JSON.stringify(body))
    });
  } catch (error) {
    if (error instanceof TypeError) {
      const err = new Error(NETWORK_ERROR_MESSAGE);
      err.cause = error;
      err.isNetworkError = true;
      err.status = 0;
      throw err;
    }
    throw error;
  }

  const contentType = response.headers.get('content-type') || '';
  const data = await parseBody(response);
  const skipExpiry = skipSessionExpiry || isLoginPath(normalized);

  // Respuesta HTML (a menudo index.html cacheado) nunca es API válida.
  const looksLikeHtml = contentType.includes('text/html')
    || (data && typeof data._raw === 'string' && /<!doctype html/i.test(data._raw));
  if (looksLikeHtml) {
    const err = new Error('No se pudo hablar con el servidor API. Probá Ctrl+F5; si sigue, avisá a Sistemas.');
    err.status = 502;
    err.isNetworkError = true;
    err.isHtmlInsteadOfApi = true;
    throw err;
  }

  if (!response.ok) {
    const status = response.status;

    // Solo 401 cierra la sesión. 403 es falta de permiso, aunque no venga allowForbidden.
    if (status === 401 && !skipExpiry) {
      triggerSessionExpired();
      // Cuenta deshabilitada: mostrar el motivo real, no "sesión expirada".
      const err = new Error(
        data?.code === 'USER_INACTIVE' && data?.message ? data.message : SESSION_EXPIRED_MESSAGE
      );
      err.status = status;
      err.isSessionExpired = true;
      err.data = data;
      throw err;
    }

    if (status === 403) {
      const err = new Error(FORBIDDEN_MESSAGE);
      err.status = 403;
      err.isForbidden = true;
      err.data = data;
      // allowForbidden: pantallas que ya esperan un 403 y muestran el texto del servidor.
      if (allowForbidden) {
        const serverMessage = buildErrorMessage(data, status);
        if (serverMessage && serverMessage !== GENERIC_ERROR_MESSAGE) {
          err.message = serverMessage;
        }
      }
      throw err;
    }

    const message = buildErrorMessage(data, status);
    const err = new Error(message);
    err.status = status;
    err.data = data;
    throw err;
  }

  return data ?? {};
}

/** GET idénticos en curso (misma URL + token + opciones): comparten la misma promesa. */
const inflightGets = new Map();

const buildGetKey = (path, options) => {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return [
    normalized,
    resolveToken(options.token) || '',
    options.allowForbidden ? 1 : 0,
    options.skipSessionExpiry ? 1 : 0,
    options.headers ? JSON.stringify(options.headers) : ''
  ].join('|');
};

/**
 * Ver requestApi. Los GET sin body se deduplican mientras están en vuelo
 * (varias pantallas pidiendo lo mismo a la vez = un solo request).
 * `dedupe: false` fuerza un request propio.
 */
export function apiFetch(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET' || options.body !== undefined || options.dedupe === false) {
    return requestApi(path, options);
  }
  const key = buildGetKey(path, options);
  const pending = inflightGets.get(key);
  if (pending) return pending;
  const promise = requestApi(path, options).finally(() => {
    if (inflightGets.get(key) === promise) inflightGets.delete(key);
  });
  inflightGets.set(key, promise);
  return promise;
}

export default apiFetch;
