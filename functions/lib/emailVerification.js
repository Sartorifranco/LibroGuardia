/**
 * Verificación del mail en el autorregistro (docs/VISITAS-DISENO.md §3.0).
 * El token viaja solo en el link del mail; en users/{id} se guarda su sha256.
 * Campos en users/{id}: emailVerified, emailVerifyTokenHash, emailVerifyExpiresAtMs, emailVerifySentAtMs.
 * Con `emailVerified: false` no se puede iniciar sesión (routes/auth.js) ni pedir accesos.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, FieldValue } = require('../firestore');
const { validateNewPassword } = require('./changePassword');
const {
  nextPasswordVersion,
  invalidatePasswordVersionCache,
  setCachedPasswordVersion
} = require('./passwordVersion');
const { getNotificationsConfig } = require('./notifications/config');
const emailChannel = require('./notifications/email');

const VERIFY_TTL_MS = 48 * 60 * 60 * 1000;
const RESEND_MIN_MS = 2 * 60 * 1000;
const TOKEN_RE = /^[0-9a-f]{64}$/;

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const newVerification = (now = Date.now()) => {
  const token = crypto.randomBytes(32).toString('hex');
  return {
    token,
    fields: {
      emailVerified: false,
      emailVerifyTokenHash: hashToken(token),
      emailVerifyExpiresAtMs: now + VERIFY_TTL_MS,
      emailVerifySentAtMs: now
    }
  };
};

/**
 * Origen de la app: solo APP_BASE_URL. No se arma con el Host del pedido: quien se
 * autoregistra lo controla y podría mandar el token a otro sitio con el mail de un tercero.
 */
const resolveAppBaseUrl = () => {
  const fromEnv = String(process.env.APP_BASE_URL || '').trim();
  return /^https?:\/\/[^/\s]+/i.test(fromEnv) ? fromEnv.replace(/\/+$/, '') : null;
};

const verificationLink = (token) => {
  const base = resolveAppBaseUrl();
  return base ? `${base}/empleado/verificar/${token}` : null;
};

/**
 * Manda el mail con el link. Sin SMTP configurado no falla: avisa en el log y
 * el usuario queda sin verificar (un admin lo puede marcar verificado).
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
const sendVerificationEmail = async ({ req, to, nombre, token }) => {
  const config = await getNotificationsConfig();
  const smtp = config.smtp || {};
  if (!smtp.host || !smtp.from) {
    console.warn('emailVerification: SMTP sin configurar; la cuenta queda sin verificar hasta que un admin la marque.');
    return { sent: false, reason: 'smtp_incompleto' };
  }
  const link = verificationLink(token);
  if (!link) {
    console.warn('emailVerification: falta APP_BASE_URL; la cuenta queda sin verificar hasta que un admin la marque.');
    return { sent: false, reason: 'app_base_url_sin_configurar' };
  }
  const saludo = nombre ? `Hola ${nombre}:` : 'Hola:';
  const text = [
    saludo,
    '',
    'Para activar tu cuenta, entrá a este link: ahí confirmás tu mail y elegís tu contraseña.',
    link,
    '',
    'El link vence en 48 horas. Si no creaste una cuenta, ignorá este mensaje.'
  ].join('\n');
  try {
    const result = await emailChannel.sendNotification({
      to: [to],
      subject: 'Confirmá tu mail — MSS Guard',
      text
    }, { smtp });
    return result.sent ? { sent: true } : { sent: false, reason: result.reason || 'no_enviado' };
  } catch (err) {
    console.warn('emailVerification: no se pudo enviar el mail:', err.message);
    return { sent: false, reason: 'error_smtp' };
  }
};

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const INVALID_LINK_MESSAGE = 'El link de confirmación no es válido o ya se usó.';
const EXPIRED_LINK_MESSAGE = 'El link de confirmación venció. Iniciá sesión con tu mail y te mandamos uno nuevo.';

/**
 * Marca verificado el usuario del token y le pone la contraseña elegida en el link.
 * La clave del autorregistro la eligió alguien que todavía no probó tener el mail:
 * se reemplaza y se suben passwordVersion para cerrar sesiones previas.
 * Token inválido, usado o vencido → error 400/410. Sin contraseña válida → 400.
 */
const verifyEmailToken = async (rawToken, { password, now = Date.now() } = {}) => {
  const token = String(rawToken || '').trim().toLowerCase();
  if (!TOKEN_RE.test(token)) throw httpError(400, 'El link de confirmación no es válido.', 'token_invalido');
  const tokenHash = hashToken(token);
  const snap = await db.collection('users').where('emailVerifyTokenHash', '==', tokenHash).limit(1).get();
  if (snap.empty) throw httpError(400, INVALID_LINK_MESSAGE, 'token_invalido');
  const found = snap.docs[0];
  if (!(Number((found.data() || {}).emailVerifyExpiresAtMs) > now)) {
    throw httpError(410, EXPIRED_LINK_MESSAGE, 'token_vencido');
  }
  const username = String((found.data() || {}).username || found.id);
  const policyError = validateNewPassword(password, { username });
  if (policyError) throw httpError(400, policyError, 'clave_invalida');
  const hashed = await bcrypt.hash(String(password), 10);

  const passwordVersion = await db.runTransaction(async (tx) => {
    const current = await tx.get(found.ref);
    const data = current.exists ? (current.data() || {}) : {};
    if (!current.exists || data.emailVerifyTokenHash !== tokenHash) {
      throw httpError(400, INVALID_LINK_MESSAGE, 'token_invalido');
    }
    if (!(Number(data.emailVerifyExpiresAtMs) > now)) {
      throw httpError(410, EXPIRED_LINK_MESSAGE, 'token_vencido');
    }
    const version = nextPasswordVersion(data);
    tx.set(found.ref, {
      password: hashed,
      passwordVersion: version,
      mustChangePassword: false,
      emailVerified: true,
      emailVerifyTokenHash: FieldValue.delete(),
      emailVerifyExpiresAtMs: FieldValue.delete(),
      emailVerifySentAtMs: FieldValue.delete(),
      emailVerifiedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { version, active: data.active !== false };
  });
  invalidatePasswordVersionCache(found.id);
  setCachedPasswordVersion(found.id, passwordVersion.version, passwordVersion.active);
  return { userId: found.id };
};

/** Nuevo token y reenvío (máximo uno cada 2 minutos). */
const resendVerification = async ({ req, userId, now = Date.now() }) => {
  const ref = db.collection('users').doc(String(userId));
  const snap = await ref.get();
  if (!snap.exists) throw httpError(404, 'Usuario no encontrado');
  const data = snap.data() || {};
  if (data.emailVerified !== false) throw httpError(400, 'Tu mail ya está confirmado.', 'ya_verificado');
  const last = Number(data.emailVerifySentAtMs) || 0;
  if (now - last < RESEND_MIN_MS) {
    const retryAfterSeconds = Math.ceil((RESEND_MIN_MS - (now - last)) / 1000);
    throw Object.assign(httpError(429, 'Ya te mandamos un mail hace un momento. Esperá 2 minutos y probá de nuevo.', 'muy_seguido'), { retryAfterSeconds });
  }
  const to = String(data.email || data.username || '').trim();
  if (!to.includes('@')) throw httpError(400, 'Tu usuario no tiene un mail cargado.');
  const { token, fields } = newVerification(now);
  await ref.set({ ...fields, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return sendVerificationEmail({ req, to, nombre: data.nombre, token });
};

/**
 * Al intentar entrar sin confirmar: link nuevo solo si el anterior venció.
 * Uno vigente no se reemplaza (no se puede invalidar el link que ya está en el correo).
 */
const resendIfExpired = async ({ req, userId, data = {}, now = Date.now() }) => {
  if (data.emailVerified !== false) return { sent: false, reason: 'ya_verificado' };
  if (data.emailVerifyTokenHash && Number(data.emailVerifyExpiresAtMs) > now) {
    return { sent: false, reason: 'vigente' };
  }
  try {
    return await resendVerification({ req, userId, now });
  } catch (err) {
    return { sent: false, reason: err.code || 'no_enviado' };
  }
};

module.exports = {
  VERIFY_TTL_MS,
  RESEND_MIN_MS,
  hashToken,
  newVerification,
  resolveAppBaseUrl,
  verificationLink,
  sendVerificationEmail,
  verifyEmailToken,
  resendVerification,
  resendIfExpired
};
