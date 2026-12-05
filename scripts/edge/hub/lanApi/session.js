'use strict';

/**
 * Sesión del guardia en el hub: cookie HttpOnly + Secure + SameSite=Strict, solo para /api.
 * El navegador la manda sola (también en el EventSource de /api/live), así el token nunca
 * pasa por JavaScript, por la URL ni por el cuerpo de una respuesta.
 */

const { TTL_SEC } = require('./jwt');

const COOKIE_NAME = 'lg_hub_session';
const COOKIE_ATTRS = 'Path=/api; HttpOnly; Secure; SameSite=Strict';

function sessionCookie(token) {
  return `${COOKIE_NAME}=${token}; Max-Age=${TTL_SEC}; ${COOKIE_ATTRS}`;
}

function clearedSessionCookie() {
  return `${COOKIE_NAME}=; Max-Age=0; ${COOKIE_ATTRS}`;
}

function sessionToken(req) {
  const header = req.headers.cookie;
  if (!header) return '';
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return '';
}

/**
 * Un POST con la cookie tiene que venir de la app del hub. El navegador manda `Origin`
 * y `Sec-Fetch-Site` en los pedidos que cambian algo; si dicen otro sitio, se rechaza.
 */
function sameOriginWrite(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return Boolean(req.headers.host) && new URL(origin).host === req.headers.host;
  } catch (_) {
    return false;
  }
}

module.exports = { COOKIE_NAME, sessionCookie, clearedSessionCookie, sessionToken, sameOriginWrite };
