const { db, FieldValue } = require('../../firestore');
const { smtpPasswordBinding } = require('./email');

const SETTINGS_DOC = 'notificationsConfig';

const EVENT_TYPES = [
  'exceptional_entry',
  'repeated_denials',
  'door_relay_failure',
  'admin_sensitive',
  'bridge_offline',
  'duress_access',
  'edge_alarm',
  'access_request',
  'ingreso_emergencia',
  'held_open',
  'usage_budget'
];

const DEFAULT_EVENT = () => ({
  enabled: false,
  recipients: []
});

const DEFAULT_CONFIG = {
  enabled: false,
  smtp: {
    host: '',
    port: 587,
    secure: false,
    user: '',
    password: '',
    from: ''
  },
  events: {
    exceptional_entry: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    repeated_denials: {
      ...DEFAULT_EVENT(),
      enabled: true,
      recipients: [],
      threshold: 3,
      windowMinutes: 10
    },
    door_relay_failure: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    admin_sensitive: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    bridge_offline: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    access_request: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    ingreso_emergencia: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    duress_access: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    edge_alarm: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    held_open: { ...DEFAULT_EVENT(), enabled: true, recipients: [] },
    usage_budget: { ...DEFAULT_EVENT(), enabled: true, recipients: [] }
  }
};

const normalizeRecipients = (list = []) => {
  if (!Array.isArray(list)) return [];
  return [...new Set(
    list
      .map((item) => String(item || '').trim().toLowerCase())
      .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
  )];
};

const normalizeEvent = (key, raw = {}) => {
  const base = DEFAULT_CONFIG.events[key] || DEFAULT_EVENT();
  const merged = { ...base, ...(raw || {}) };
  const event = {
    enabled: merged.enabled !== false,
    recipients: normalizeRecipients(merged.recipients)
  };
  if (key === 'repeated_denials') {
    event.threshold = Math.max(2, Math.min(20, Number(merged.threshold) || base.threshold || 3));
    event.windowMinutes = Math.max(1, Math.min(120, Number(merged.windowMinutes) || base.windowMinutes || 10));
  }
  return event;
};

const normalizeConfig = (raw = {}) => {
  const smtpRaw = raw.smtp || {};
  const events = {};
  EVENT_TYPES.forEach((key) => {
    events[key] = normalizeEvent(key, raw.events?.[key]);
  });
  const smtp = {
    host: String(smtpRaw.host || '').trim(),
    port: Number(smtpRaw.port) || 587,
    secure: smtpRaw.secure === true,
    user: String(smtpRaw.user || '').trim(),
    password: String(smtpRaw.password || ''),
    from: String(smtpRaw.from || '').trim()
  };
  if (typeof smtpRaw.passwordBinding === 'string') {
    smtp.passwordBinding = smtpRaw.passwordBinding;
  }
  return {
    enabled: raw.enabled === true,
    smtp,
    events,
    updatedAt: raw.updatedAt || null
  };
};

const getNotificationsConfig = async () => {
  const snap = await db.collection('settings').doc(SETTINGS_DOC).get();
  if (!snap.exists) return normalizeConfig(DEFAULT_CONFIG);
  return normalizeConfig({ ...DEFAULT_CONFIG, ...snap.data() });
};

/** Vista pública: nunca expone el password SMTP en claro. */
const publicNotificationsConfig = (config) => {
  const normalized = normalizeConfig(config);
  const { passwordBinding: _binding, ...smtp } = normalized.smtp;
  return {
    ...normalized,
    smtp: {
      ...smtp,
      password: '',
      hasPassword: Boolean(String(config?.smtp?.password || '').trim())
    }
  };
};

const saveNotificationsConfig = async (updates = {}) => {
  const current = await getNotificationsConfig();
  const { passwordBinding: _ignored, ...smtpUpdates } = updates.smtp || {};
  const nextSmtp = {
    ...current.smtp,
    ...smtpUpdates
  };
  if (String(smtpUpdates.password || '').trim()) {
    nextSmtp.password = String(smtpUpdates.password);
  } else {
    // Password vacío: se conserva el guardado solo si sigue siendo el mismo servidor y usuario.
    // Si cambian, hay que volver a escribir la contraseña.
    const sameServer = smtpPasswordBinding(nextSmtp) === smtpPasswordBinding(current.smtp);
    nextSmtp.password = sameServer ? (current.smtp.password || '') : '';
  }
  nextSmtp.passwordBinding = nextSmtp.password ? smtpPasswordBinding(nextSmtp) : '';

  const nextEvents = { ...current.events };
  EVENT_TYPES.forEach((key) => {
    if (updates.events?.[key]) {
      nextEvents[key] = normalizeEvent(key, {
        ...current.events[key],
        ...updates.events[key]
      });
    }
  });

  const payload = normalizeConfig({
    enabled: updates.enabled !== undefined ? updates.enabled === true : current.enabled,
    smtp: nextSmtp,
    events: nextEvents
  });

  await db.collection('settings').doc(SETTINGS_DOC).set({
    ...payload,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  return getNotificationsConfig();
};

module.exports = {
  SETTINGS_DOC,
  EVENT_TYPES,
  DEFAULT_CONFIG,
  normalizeConfig,
  getNotificationsConfig,
  publicNotificationsConfig,
  saveNotificationsConfig
};
