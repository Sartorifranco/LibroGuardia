const { db, FieldValue, Timestamp } = require('./firestore');
const { normalizeIdNumber, parseScanData } = require('./dniParser');
const { triggerRelay } = require('./sr201');
const { resolveAuthorizationForAccess, getAuthorizationLabel } = require('./authorizations');
const {
  DEFAULT_ACCESS_CONTROL,
  getAccessControlConfig,
  logAccessEvent
} = require('./lib/accessControlStore');
const {
  buildNameKey,
  buildFullName,
  getArgentinaDateParts,
  normalizeDni
} = require('./lib/normalize');
const {
  TOLERANCIA_MINUTOS,
  evaluateAuthorizationCandidates
} = require('./lib/accessValidation');
const {
  buildNominaAccessMessage,
  prefetchNominaAccessData,
  canNominaOverrideDenial
} = require('./lib/accessNominaMessages');
const { hydrateAuthorizationForRead } = require('./lib/transportCsvParser');
const { applyDoorRestrictionForIngreso } = require('./lib/doorAccess');
const {
  findEligibleVisita,
  findVisitaByPassCode,
  markVisitaEstado,
  nextEstadoForMovement
} = require('./lib/visitasAccess');
const { looksLikePassCode } = require('./lib/visitPassCode');

/** DNI leído; un código de pase (MSSV1.) no es DNI. */
const scannedDni = (value) => (looksLikePassCode(value) ? '' : normalizeDni(value));
const { runWithKioskProfile, mark: profileMark, finish: profileFinish } = require('./lib/kioskProfile');

const findPersonalMaster = async (idNumber) => {
  const idNumberNormalized = normalizeIdNumber(idNumber);
  if (!idNumberNormalized) return null;

  const snap = await db.collection('personalMaster')
    .where('idNumberNormalized', '==', idNumberNormalized)
    .limit(1)
    .get();

  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ...doc.data() };
};

/** Cuántos docs de people traer por DNI para detectar duplicados (limit(1) elegía uno arbitrario). */
const DNI_DUPLICATE_PROBE_LIMIT = 5;

/**
 * Resuelve la persona de `people` para una lectura.
 *
 * Reglas (control de acceso físico, fail-closed):
 * - Con DNI leído: SOLO se busca por DNI. Si nadie tiene ese DNI → no_encontrado.
 *   Nunca se cae a buscar por nombre (homónimos) ni se escribe el DNI leído en
 *   otra ficha.
 * - Si más de una persona ACTIVA comparte el DNI → `dni_duplicado` (se deniega y
 *   se loguea para que un admin corrija los datos).
 * - Sin DNI (formatos que solo traen nombre): match exacto por nameKey y solo si
 *   hay un único candidato. Sin escrituras.
 */
const resolvePersonForValidarAcceso = async ({ dni, nombre, apellido }) => {
  const fullName = buildFullName(nombre, apellido);
  if (looksLikePassCode(dni)) {
    // QR de visita: se resuelve contra `visitas` por código, nunca contra people.
    return { person: null, personId: null, resolutionPath: 'pase_visita', nameSnapshot: fullName, dniNormalized: null };
  }
  const dniNormalized = normalizeDni(dni);
  const nameKey = buildNameKey(nombre, apellido);

  let resolutionPath = 'no_encontrado';
  let personDoc = null;
  let duplicatePersonIds = null;

  if (dniNormalized) {
    const snap = await db.collection('people')
      .where('dniNormalized', '==', dniNormalized)
      .limit(DNI_DUPLICATE_PROBE_LIMIT)
      .get();
    profileMark('resolvePerson.queryByDni');
    if (!snap.empty) {
      const activeDocs = snap.docs.filter((doc) => (doc.data() || {}).active !== false);
      if (activeDocs.length > 1) {
        resolutionPath = 'dni_duplicado';
        duplicatePersonIds = activeDocs.map((doc) => doc.id);
        console.error('[accessControl] DNI duplicado en people: más de una persona activa. '
          + 'Se deniega el acceso hasta que un admin unifique las fichas.', {
          dniNormalized,
          personIds: duplicatePersonIds
        });
      } else {
        // 1 activa → esa. 0 activas → la (primera) inactiva, para denegar como persona_inactiva.
        personDoc = activeDocs[0] || snap.docs[0];
        resolutionPath = 'dni';
      }
    }
  } else if (nameKey) {
    const snap = await db.collection('people')
      .where('nameKey', '==', nameKey)
      .limit(2)
      .get();
    profileMark('resolvePerson.queryByNameKey');
    if (snap.docs.length === 1) {
      personDoc = snap.docs[0];
      resolutionPath = 'nameKey';
    } else if (snap.docs.length > 1) {
      resolutionPath = 'nombre_ambiguo';
      console.warn('[accessControl] Lectura sin DNI con nombre ambiguo (más de una persona); no se resuelve', {
        nameKey
      });
    }
  }

  console.log('[accessControl] Resolución de persona', {
    resolutionPath,
    dniNormalized: dniNormalized || null,
    nameKey: nameKey || null
  });

  if (!personDoc) {
    return {
      person: null,
      personId: null,
      resolutionPath,
      nameSnapshot: fullName,
      dniNormalized: dniNormalized || null,
      ...(duplicatePersonIds ? { duplicatePersonIds } : {})
    };
  }

  const person = { id: personDoc.id, ...personDoc.data() };

  return {
    person,
    personId: personDoc.id,
    resolutionPath,
    nameSnapshot: person.nombre || person.name || fullName,
    dniNormalized: dniNormalized || person.dniNormalized || null
  };
};

/** Los logAccessEvent del kiosk son fire-and-forget, pero un fallo no puede pasar en silencio. */
const logAccessEventFailure = (err) => {
  console.error('[accessControl] No se pudo registrar accessEvent (auditoría incompleta)', err?.message || err);
};

const mapAuthorizationDocs = (snap) =>
  snap.docs.map((doc) => hydrateAuthorizationForRead({ id: doc.id, ...doc.data() }));

const fetchPrimaryAuthorizations = async (personId, today) => {
  const col = db.collection('authorizations');
  const [permanentSnap, citacionSnap] = await Promise.all([
    col
      .where('personId', '==', personId)
      .where('active', '==', true)
      .where('type', '==', 'permanent')
      .get(),
    col
      .where('personId', '==', personId)
      .where('active', '==', true)
      .where('type', '==', 'citacion')
      .where('appointmentDate', '==', today)
      .get()
  ]);
  profileMark('decidirAcceso.fetchPrimaryAuthorizations');

  return {
    permanentDocs: mapAuthorizationDocs(permanentSnap),
    citacionDocs: mapAuthorizationDocs(citacionSnap)
  };
};

const fetchRangeAuthorizations = async (personId, today) => {
  // TODO: authorizations.js legacy usa type "visit"; el modelo nuevo dice "visita".
  // Se aceptan ambos hasta unificar el backfill/migración.
  const snap = await db.collection('authorizations')
    .where('personId', '==', personId)
    .where('active', '==', true)
    .where('type', 'in', ['visita', 'visit', 'temporal'])
    .where('startDate', '<=', today)
    .get();
  profileMark('decidirAcceso.fetchRangeAuthorizations');

  return mapAuthorizationDocs(snap).filter((auth) => {
    const endDate = auth.endDate || auth.startDate;
    return endDate && today <= endDate;
  });
};

const fetchAuthorizationsForPerson = async (personId, today) => {
  const { permanentDocs, citacionDocs } = await fetchPrimaryAuthorizations(personId, today);
  return { permanentDocs, citacionDocs, rangeDocs: [] };
};

const writeAccessEntry = async ({
  personId,
  authorizationId,
  nameSnapshot,
  dniSnapshot,
  tipoMovimiento,
  channel,
  authorized,
  denialReason,
  guardId,
  authorizationType = null,
  registeredBy = null,
  doorId = null,
  doorName = null
}) => {
  const payload = {
    personId: personId || null,
    authorizationId: authorizationId || null,
    nameSnapshot: nameSnapshot || '',
    dniSnapshot: dniSnapshot || null,
    tipoMovimiento,
    channel,
    authorized: Boolean(authorized),
    denialReason: denialReason || null,
    guardId: guardId || null,
    timestamp: FieldValue.serverTimestamp(),
    notes: null,
    type: 'personal',
    movementType: tipoMovimiento,
    name: nameSnapshot || '',
    idNumber: dniSnapshot || '',
    entrySource: channel === 'molinete' ? 'kiosk' : 'manual',
    accessAuthorized: Boolean(authorized),
    accessReason: denialReason || authorizationType,
    authorizationType: authorizationType || null,
    registeredBy: registeredBy || guardId || null,
    eventTime: getArgentinaDateParts().timeString
  };
  if (doorId) {
    payload.doorId = doorId;
    payload.doorName = doorName || null;
  }

  const entryRef = await db.collection('entries').add(payload);
  profileMark('validarAcceso.writeAccessEntry');
  return entryRef.id;
};

const decidirAcceso = async ({
  dni = '',
  nombre = '',
  apellido = '',
  tipoMovimiento = 'ingreso',
  referenceDate = new Date(),
  doorId = null,
  resolvedPerson = null
}) => {
  const { dateString: today, dayCode } = getArgentinaDateParts(referenceDate);
  const passCode = looksLikePassCode(dni) ? String(dni).trim() : null;
  const dniNormalized = scannedDni(dni);
  const nameSnapshot = buildFullName(nombre, apellido);
  const visitaDni = (visita) => normalizeDni(visita?.dniVisitanteNormalized || visita?.dniVisitante || '') || null;

  if (tipoMovimiento === 'egreso') {
    const resolved = resolvedPerson || await resolvePersonForValidarAcceso({ dni, nombre, apellido });
    profileMark(resolvedPerson ? 'decidirAcceso.resolvePerson.reused' : 'decidirAcceso.resolvePerson');
    const visitaMatch = await findEligibleVisita({
      dniNormalized: dniNormalized || resolved.dniNormalized,
      passCode,
      doorId,
      movementType: 'egreso'
    });
    if (visitaMatch.visita) {
      return {
        authorized: true,
        denialReason: null,
        personId: resolved.personId,
        personName: visitaMatch.visita.nombreVisitante || resolved.nameSnapshot || nameSnapshot,
        authorization: null,
        authorizationType: 'visita_empleado',
        dniNormalized: dniNormalized || resolved.dniNormalized || visitaDni(visitaMatch.visita),
        allowedDoorIds: visitaMatch.allowedDoorIds,
        visitaId: visitaMatch.visita.id,
        photoDataUrl: visitaMatch.visita.photoDataUrl || null
      };
    }
    if (visitaMatch.reason === 'puerta_no_autorizada') {
      return {
        authorized: false,
        denialReason: 'puerta_no_autorizada',
        personId: resolved.personId,
        personName: resolved.nameSnapshot || nameSnapshot,
        authorization: null,
        authorizationType: null,
        dniNormalized: dniNormalized || resolved.dniNormalized,
        allowedDoorIds: visitaMatch.allowedDoorIds || null,
        visitaId: null
      };
    }
    return {
      authorized: true,
      denialReason: null,
      personId: resolved.personId,
      personName: resolved.nameSnapshot || nameSnapshot,
      authorization: null,
      authorizationType: null,
      dniNormalized: dniNormalized || resolved.dniNormalized,
      allowedDoorIds: resolved.person?.allowedDoorIds ?? null,
      visitaId: null
    };
  }

  const resolved = resolvedPerson || await resolvePersonForValidarAcceso({ dni, nombre, apellido });
  profileMark(resolvedPerson ? 'decidirAcceso.resolvePerson.reused' : 'decidirAcceso.resolvePerson');
  let authorization = null;
  let authorizationType = null;
  let authorized = false;
  let denialReason = null;

  if (resolved.resolutionPath === 'dni_duplicado') {
    denialReason = 'dni_duplicado';
    console.error('[accessControl] Acceso denegado: DNI compartido por varias personas activas', {
      dniNormalized: resolved.dniNormalized,
      personIds: resolved.duplicatePersonIds || null
    });
  } else if (!resolved.personId) {
    denialReason = 'no_encontrado';
    console.log('[accessControl] Acceso denegado: persona no encontrada');
  } else if (resolved.person?.active === false) {
    denialReason = 'persona_inactiva';
    console.log('[accessControl] Acceso denegado: persona inactiva', { personId: resolved.personId });
  } else {
    const { permanentDocs, citacionDocs } = await fetchPrimaryAuthorizations(resolved.personId, today);
    let evaluation = evaluateAuthorizationCandidates({
      permanentDocs,
      citacionDocs,
      rangeDocs: [],
      today,
      dayCode,
      referenceDate
    });

    if (!evaluation.authorization) {
      const rangeDocs = await fetchRangeAuthorizations(resolved.personId, today);
      evaluation = evaluateAuthorizationCandidates({
        permanentDocs: [],
        citacionDocs: [],
        rangeDocs,
        today,
        dayCode,
        referenceDate
      });
    }

    authorization = evaluation.authorization;
    denialReason = evaluation.denialReason;

    if (!authorization) {
      console.log('[accessControl] Sin autorización por personId, probando fallback legacy');
      authorization = await resolveAuthorizationForAccess({
        idNumber: dniNormalized,
        name: resolved.nameSnapshot,
        referenceDate: today,
        person: resolved.person
      });
      profileMark('decidirAcceso.legacyAuthorizationFallback');
    }

    // Una autorización que pertenece a OTRA persona nunca autoriza a ésta
    // (ni aporta su lista de puertas). Si el DNI de la autorización coincide con
    // el leído es la misma identidad (p. ej. ficha fusionada) y se respeta.
    const authDni = normalizeDni(authorization?.idNumberNormalized || authorization?.idNumber || '');
    const ownDni = dniNormalized || resolved.dniNormalized || '';
    if (
      authorization?.personId
      && authorization.personId !== resolved.personId
      && !(authDni && ownDni && authDni === ownDni)
    ) {
      console.error('[accessControl] Autorización de otra persona descartada', {
        personId: resolved.personId,
        authorizationId: authorization.id,
        authorizationPersonId: authorization.personId
      });
      authorization = null;
    }

    if (authorization) {
      authorized = true;
      authorizationType = authorization.type;
      denialReason = null;
      console.log('[accessControl] Acceso autorizado', {
        personId: resolved.personId,
        authorizationType,
        authorizationId: authorization.id
      });
    } else if (!denialReason) {
      denialReason = 'sin_citacion_para_hoy';
      console.log('[accessControl] Acceso denegado: sin autorización vigente hoy', {
        personId: resolved.personId
      });
    }
  }

  // Persona: usar people.allowedDoorIds (lista vacía/ausente = ninguna puerta).
  // Si la autorización trae lista propia, tiene prioridad (casos especiales).
  let allowedDoorIds = authorization?.allowedDoorIds != null
    ? authorization.allowedDoorIds
    : (resolved.person?.allowedDoorIds ?? []);

  let visitaId = null;

  // Visitas de empleados (colección 'visitas'): si no hubo auth clásica, o como
  // refuerzo cuando la persona no está en people.
  // Una visita NUNCA revive a una persona dada de baja en people (active=false)
  // ni resuelve un DNI duplicado.
  const visitaBlocked = resolved.person?.active === false || denialReason === 'dni_duplicado';
  if (!authorized && visitaBlocked) {
    console.log('[accessControl] Visita no evaluada: persona inactiva o DNI duplicado', {
      personId: resolved.personId,
      denialReason
    });
  }
  if (!authorized && !visitaBlocked) {
    const visitaMatch = await findEligibleVisita({
      dniNormalized: dniNormalized || resolved.dniNormalized,
      passCode,
      doorId,
      movementType: 'ingreso'
    });
    profileMark('decidirAcceso.findEligibleVisita');
    if (visitaMatch.visita) {
      authorized = true;
      denialReason = null;
      authorizationType = 'visita_empleado';
      allowedDoorIds = visitaMatch.allowedDoorIds;
      visitaId = visitaMatch.visita.id;
      console.log('[accessControl] Acceso autorizado por visita de empleado', {
        visitaId,
        doorId
      });
      return {
        authorized: true,
        denialReason: null,
        personId: resolved.personId,
        personName: visitaMatch.visita.nombreVisitante || resolved.nameSnapshot || nameSnapshot,
        authorization: null,
        authorizationType: 'visita_empleado',
        dniNormalized: dniNormalized || resolved.dniNormalized || visitaDni(visitaMatch.visita),
        allowedDoorIds,
        visitaId,
        photoDataUrl: visitaMatch.visita.photoDataUrl || null
      };
    }
    if (visitaMatch.reason === 'puerta_no_autorizada') {
      return {
        authorized: false,
        denialReason: 'puerta_no_autorizada',
        personId: resolved.personId,
        personName: resolved.nameSnapshot || nameSnapshot,
        authorization: null,
        authorizationType: null,
        dniNormalized: dniNormalized || resolved.dniNormalized,
        allowedDoorIds: visitaMatch.allowedDoorIds || null,
        visitaId: null
      };
    }
    if (passCode && visitaMatch.reason) denialReason = visitaMatch.reason;
  }

  const restricted = applyDoorRestrictionForIngreso({
    authorized,
    denialReason,
    allowedDoorIds,
    doorId,
    movementType: tipoMovimiento
  });

  if (authorized && !restricted.authorized) {
    console.log('[accessControl] Acceso denegado: puerta no autorizada', {
      personId: resolved.personId,
      doorId,
      allowedDoorIds
    });
  }

  return {
    authorized: restricted.authorized,
    denialReason: restricted.denialReason,
    personId: resolved.personId,
    personName: resolved.nameSnapshot || nameSnapshot,
    authorization,
    authorizationType,
    dniNormalized,
    allowedDoorIds,
    visitaId
  };
};

const validarAcceso = async ({
  dni = '',
  nombre = '',
  apellido = '',
  tipoMovimiento = 'ingreso',
  channel = 'molinete',
  guardId = null,
  doorId = null,
  resolvedPerson = null
}) => {
  const dniNormalized = scannedDni(dni);
  const nameSnapshot = buildFullName(nombre, apellido);

  let decision;
  try {
    decision = await decidirAcceso({
      dni,
      nombre,
      apellido,
      tipoMovimiento,
      doorId,
      resolvedPerson
    });
    profileMark('validarAcceso.decidirAcceso.done');
  } catch (err) {
    console.error('[accessControl] Error interno en validarAcceso', err);
    decision = {
      authorized: false,
      denialReason: 'error_interno',
      personId: null,
      personName: nameSnapshot,
      authorization: null,
      authorizationType: null,
      dniNormalized
    };
  }

  const entryId = await writeAccessEntry({
    personId: decision.personId,
    authorizationId: decision.authorization?.id || decision.visitaId || null,
    nameSnapshot: decision.personName,
    dniSnapshot: decision.dniNormalized || dniNormalized,
    tipoMovimiento,
    channel,
    authorized: decision.authorized,
    denialReason: decision.denialReason,
    guardId,
    authorizationType: decision.authorizationType,
    registeredBy: guardId,
    doorId
  });

  if (decision.authorized && decision.visitaId) {
    try {
      await markVisitaEstado(decision.visitaId, nextEstadoForMovement(tipoMovimiento));
    } catch (err) {
      console.error('[accessControl] No se pudo actualizar estado de visita', err.message);
    }
  }

  return {
    authorized: decision.authorized,
    denialReason: decision.denialReason,
    personId: decision.personId,
    personName: decision.personName,
    authorizationType: decision.authorizationType,
    entryId,
    allowedDoorIds: decision.allowedDoorIds ?? null,
    visitaId: decision.visitaId || null,
    dniNormalized: decision.dniNormalized || dniNormalized || null
  };
};

const evaluatePersonalAccess = async ({
  movementType = 'ingreso',
  idNumber,
  name = '',
  firstName = '',
  lastName = '',
  entrySource = 'manual',
  allowManualOverride = null,
  guardId = null,
  referenceDate = getArgentinaDateParts().dateString
}) => {
  const config = await getAccessControlConfig();

  if (movementType !== 'ingreso') {
    return {
      authorized: true,
      reason: 'egreso',
      authorization: null,
      authorizationType: null,
      authorizationLabel: 'Egreso',
      master: null,
      displayName: name,
      message: 'Egreso registrado',
      config
    };
  }

  if (entrySource === 'manual' && (allowManualOverride ?? config.allowManualOverride)) {
    return {
      authorized: true,
      reason: allowManualOverride === true ? 'ingreso_excepcional' : 'manual_override',
      authorization: null,
      authorizationType: allowManualOverride === true ? 'ingreso_excepcional' : 'manual_override',
      authorizationLabel: allowManualOverride === true ? 'Ingreso excepcional' : 'Autorización manual',
      master: null,
      displayName: name,
      message: `Autorización manual${name ? `: ${name}` : ''}`,
      config
    };
  }

  const parsedName = name || buildFullName(firstName, lastName);
  const nameParts = parsedName.split(/\s+/).filter(Boolean);
  const apellido = lastName || nameParts[0] || '';
  const nombreParsed = firstName || nameParts.slice(1).join(' ') || parsedName;

  const decision = await decidirAcceso({
    dni: idNumber,
    nombre: nombreParsed,
    apellido,
    tipoMovimiento: movementType,
    referenceDate: new Date(`${referenceDate}T12:00:00`)
  });

  const result = decision;

  const master = result.personId
    ? { id: result.personId, personId: result.personId, name: result.personName }
    : (looksLikePassCode(idNumber) ? null : await findPersonalMaster(idNumber));

  const authorizationLabel = result.authorized
    ? getAuthorizationLabel(result.authorizationType)
    : getAuthorizationLabel(null);

  return {
    authorized: result.authorized,
    reason: result.denialReason || (result.authorized ? result.authorizationType : 'denied'),
    authorization: result.authorization,
    authorizationType: result.authorizationType,
    authorizationLabel,
    master,
    displayName: result.personName || parsedName,
    message: result.authorized
      ? `${authorizationLabel}${result.personName ? `: ${result.personName}` : ''}`
      : config.denyMessage,
    config,
    denialReason: result.denialReason
  };
};

const optionalString = (value) => (typeof value === 'string' && value ? value : undefined);

// Lo único que puede viajar al cliente: la config de acceso (bridgeSecret, bridgeUrl, host)
// y lo que devuelven los drivers (host/port, respuesta del puente) quedan en el servidor.
const toPublicRelay = (relay) => {
  if (!relay || typeof relay !== 'object') return { triggered: false };
  const out = { triggered: relay.triggered === true };
  if (typeof relay.skipped === 'boolean') out.skipped = relay.skipped;
  if (typeof relay.confirmed === 'boolean') out.confirmed = relay.confirmed;
  ['message', 'error', 'via', 'command', 'mode'].forEach((key) => {
    const value = optionalString(relay[key]);
    if (value !== undefined) out[key] = value;
  });
  if (Number.isFinite(relay.seconds)) out.seconds = relay.seconds;
  return out;
};

const toPublicAccessResult = (access = {}) => ({
  authorized: access.authorized === true,
  reason: String(access.reason || ''),
  authorizationType: access.authorizationType || null,
  authorizationLabel: optionalString(access.authorizationLabel) || null,
  message: optionalString(access.message) || null,
  displayName: optionalString(access.displayName) || null,
  relay: toPublicRelay(access.relay),
  door: access.door
    ? { id: access.door.id || null, name: access.door.name || null, airlockRole: access.door.airlockRole || null }
    : null,
  airlock: access.airlock
    ? { groupId: access.airlock.groupId || null, groupName: access.airlock.groupName || null, state: access.airlock.state ?? null }
    : null
});

const triggerAccessIfAuthorized = async (params) =>
  toPublicAccessResult(await evaluateAndTriggerAccess(params));

const evaluateAndTriggerAccess = async ({
  movementType,
  idNumber,
  name,
  entrySource,
  entryId,
  username,
  allowManualOverride = null,
  doorId = null,
  readerId = null
}) => {
  const { openDoor } = require('./doorController');
  const access = await evaluatePersonalAccess({
    movementType,
    idNumber,
    name,
    entrySource,
    allowManualOverride,
    guardId: username
  });
  const config = access.config;

  if (!access.authorized || movementType !== config.triggerOn) {
    await logAccessEvent({
      type: 'denied',
      movementType,
      idNumber,
      name: access.displayName || name,
      entrySource,
      entryId,
      username,
      reason: access.reason,
      authorizationType: access.authorizationType,
      relayTriggered: false,
      doorId: doorId || null
    });
    return { ...access, relay: { triggered: false, skipped: true } };
  }

  if (!config.enabled) {
    await logAccessEvent({
      type: 'authorized',
      movementType,
      idNumber,
      name: access.displayName || name,
      entrySource,
      entryId,
      username,
      reason: access.reason,
      authorizationType: access.authorizationType,
      relayTriggered: false,
      note: 'Autorizado pero el relevador está deshabilitado',
      doorId: doorId || null
    });
    return {
      ...access,
      relay: { triggered: false, skipped: true, message: 'Autorizado sin activar relevador (deshabilitado)' }
    };
  }

  try {
    const openResult = await openDoor({
      doorId,
      readerId,
      username,
      personId: access.master?.personId || null,
      entryId,
      authMethod: 'dni',
      movementType
    });
    return { ...access, relay: openResult.relay, door: openResult.door, airlock: openResult.airlock };
  } catch (err) {
    await logAccessEvent({
      type: 'authorized',
      movementType,
      idNumber,
      name: access.displayName || name,
      entrySource,
      entryId,
      username,
      reason: access.reason,
      authorizationType: access.authorizationType,
      relayTriggered: false,
      relayError: err.message,
      doorId: doorId || null
    });
    return {
      ...access,
      relay: { triggered: false, error: err.message }
    };
  }
};

const processKioskScan = async ({ rawData, username, doorId = null, readerId = 'default' }) =>
  runWithKioskProfile({ doorId, readerId, username }, async () => {
  const { openDoor, resolveDoorContext, buildRelayConfigForDoor } = require('./doorController');
  const { resolveScanContext } = require('./lib/accessAuthMethods');
  const { inferMovementTypeForToday } = require('./lib/inferMovementType');
  const { parseReaderPrefixedScan, resolveReaderFixedMovement } = require('./lib/doorsConfig');
  const { shouldAttemptRelay, resolveRelayMode, buildLocalRelayPayload } = require('./lib/relayDispatch');
  profileMark('kiosk.requireModules');

  const prefixed = parseReaderPrefixedScan(rawData);
  const effectiveRawData = prefixed?.payload || rawData;
  const effectiveReaderId = prefixed?.readerId || readerId || 'default';
  const isGuardDesk = effectiveReaderId === 'guard-desk';

  const [{ door, airlockState }, config] = await Promise.all([
    resolveDoorContext({ doorId, readerId: effectiveReaderId }),
    getAccessControlConfig()
  ]);
  profileMark('kiosk.doorContext+accessConfig');
  const scan = await resolveScanContext({ rawData: effectiveRawData, door });
  profileMark('kiosk.resolveScanContext');

  if (!scan.ok) {
    profileFinish({ ok: false, reason: 'scan_not_ok' });
    return {
      ok: false,
      authorized: false,
      message: scan.message,
      authMethod: scan.authMethod || null,
      door: { id: door.id, name: door.name },
      airlock: airlockState
    };
  }

  let idNumber = scan.idNumber || '';
  let firstName = scan.firstName || '';
  let lastName = scan.lastName || '';
  let parsed = scan.parsed || {};
  let scanFormat = parsed.format || scan.authMethod || 'unknown';

  if ((scan.authMethod === 'credential' || scan.authMethod === 'biometric') && scan.person) {
    idNumber = scan.person.dniNormalized || scan.person.idNumberNormalized || '';
    const fullName = scan.displayName || scan.person.name || scan.person.nombre || '';
    const parts = fullName.split(/\s+/).filter(Boolean);
    lastName = parts[0] || '';
    firstName = parts.slice(1).join(' ') || fullName;
  } else if (scan.authMethod === 'credential') {
    parsed = { format: 'credential' };
    scanFormat = 'credential';
  } else if (scan.authMethod === 'biometric') {
    parsed = { format: 'biometric' };
    scanFormat = 'biometric';
  } else if (scan.authMethod === 'visita_qr') {
    idNumber = scan.passCode;
    parsed = { format: 'visita_qr' };
    scanFormat = 'visita_qr';
  } else {
    parsed = scan.parsed || parseScanData(effectiveRawData);
    idNumber = normalizeIdNumber(parsed.idNumber || idNumber);
    firstName = parsed.firstName || firstName;
    lastName = parsed.lastName || lastName;
    scanFormat = parsed.format || 'unknown';
  }

  const fallbackName = scan.displayName
    || parsed.name
    || [lastName, firstName].filter(Boolean).join(' ').trim();

  if (!idNumber && !fallbackName && scan.authMethod !== 'credential' && scan.authMethod !== 'biometric') {
    profileFinish({ ok: false, reason: 'unreadable_document' });
    return {
      ok: false,
      authorized: false,
      message: 'No se pudo leer el documento. Acerque nuevamente el DNI.',
      scanFormat,
      door: { id: door.id, name: door.name }
    };
  }

  const resolvedPerson = scan.person && (scan.authMethod === 'credential' || scan.authMethod === 'biometric')
    ? {
      person: scan.person,
      personId: scan.person.id || null,
      resolutionPath: scan.authMethod,
      nameSnapshot: scan.displayName || scan.person.name || scan.person.nombre || '',
      dniNormalized: idNumber || scan.person.dniNormalized || null
    }
    : await resolvePersonForValidarAcceso({
      dni: idNumber,
      nombre: firstName,
      apellido: lastName
    });
  profileMark('kiosk.resolvePerson_preValidar');

  const isVisitaQr = scan.authMethod === 'visita_qr';
  const fixedMovement = prefixed?.direction
    || resolveReaderFixedMovement(door, effectiveReaderId);
  let movementType = fixedMovement;
  if (!movementType && isVisitaQr) {
    const visita = await findVisitaByPassCode(idNumber);
    movementType = visita?.estado === 'ingreso_registrado' ? 'egreso' : 'ingreso';
  }
  if (!movementType) {
    movementType = await inferMovementTypeForToday({
      personId: resolvedPerson.personId,
      dniNormalized: idNumber || resolvedPerson.dniNormalized
    });
  }
  profileMark('kiosk.inferMovementType');

  let result;
  let nominaPrefetch = null;
  if (scan.authMethod === 'credential' && scan.authorization && !scan.person) {
    result = {
      authorized: true,
      personId: null,
      personName: scan.displayName || scan.credentialCode,
      authorizationType: scan.authorization.type || 'credential',
      denialReason: null,
      entryId: null
    };
  } else if (movementType === 'egreso') {
    result = await validarAcceso({
      dni: idNumber,
      nombre: firstName,
      apellido: lastName,
      tipoMovimiento: 'egreso',
      channel: 'molinete',
      guardId: username,
      doorId: door.id,
      resolvedPerson
    });
  } else {
    // validarAcceso (auth) y prefetch de nómina son independientes tras resolver persona.
    const [accessResult, prefetch] = await Promise.all([
      validarAcceso({
        dni: idNumber,
        nombre: firstName,
        apellido: lastName,
        tipoMovimiento: 'ingreso',
        channel: 'molinete',
        guardId: username,
        doorId: door.id,
        resolvedPerson
      }),
      isVisitaQr ? Promise.resolve(null) : prefetchNominaAccessData({
        personId: resolvedPerson.personId,
        dniNormalized: idNumber || resolvedPerson.dniNormalized
      })
    ]);
    result = accessResult;
    nominaPrefetch = prefetch;
  }
  profileMark('kiosk.validarAcceso+nominaPrefetch');
  // El código del QR es el secreto del pase: no viaja a logs ni respuestas; se usa el DNI de la visita.
  if (isVisitaQr) idNumber = result.dniNormalized || '';

  let authorized = movementType === 'egreso' ? true : result.authorized;
  let denialReason = result.denialReason;
  let message = movementType === 'egreso'
    ? (result.personName ? `Egreso registrado: ${result.personName}` : 'Egreso registrado')
    : (result.authorized
      ? `${getAuthorizationLabel(result.authorizationType)}${result.personName ? `: ${result.personName}` : ''}`
      : config.denyMessage);

  if (movementType === 'ingreso') {
    const peoplePerson = resolvedPerson.person || scan.person || null;
    const nominaAccess = isVisitaQr ? null : await buildNominaAccessMessage({
      personId: result.personId,
      dniNormalized: idNumber,
      personName: result.personName,
      prefetched: nominaPrefetch,
      person: peoplePerson,
      doorId: door.id
    });
    profileMark('kiosk.buildNominaAccessMessage');

    if (nominaAccess) {
      const overrideAllowed = canNominaOverrideDenial({
        person: peoplePerson,
        denialReason: result.denialReason
      });
      if (nominaAccess.authorized === true) {
        if (authorized || overrideAllowed) {
          message = nominaAccess.message;
          authorized = true;
        } else {
          // La nómina no revive bajas / no encontrados / errores internos.
          console.log('[accessControl] Override de nómina ignorado', {
            personId: result.personId,
            denialReason: result.denialReason,
            nominaReason: nominaAccess.reason
          });
        }
      } else if (nominaAccess.authorized === false) {
        message = nominaAccess.message;
        authorized = false;
        denialReason = nominaAccess.reason || denialReason;
      }
    }

    // Lista de puertas: persona (people) o authorization (credencial sin personId).
    const allowedDoorIds = scan.person?.allowedDoorIds
      ?? resolvedPerson.person?.allowedDoorIds
      ?? result.allowedDoorIds
      ?? scan.authorization?.allowedDoorIds
      ?? null;

    const doorCheck = applyDoorRestrictionForIngreso({
      authorized,
      denialReason,
      message,
      allowedDoorIds,
      doorId: door.id,
      movementType: 'ingreso'
    });
    authorized = doorCheck.authorized;
    denialReason = doorCheck.denialReason;
    if (!doorCheck.authorized && doorCheck.message) {
      message = doorCheck.message;
    }
    profileMark('kiosk.applyDoorRestriction');
  }

  let relayTriggered = false;
  let relayError = null;
  // true = placa confirmó, false = enviado "sin confirmación", null = n/a o desconocido.
  let relayConfirmed = null;
  let airlock = airlockState ? { groupId: door.airlockGroupId, state: airlockState } : null;

  // 'cloud' (default): la nube dispara el relé. 'local': lo dispara el bridge de la puerta.
  const relayMode = resolveRelayMode(door);

  const responsePayload = {
    ok: true,
    authorized,
    movementType,
    movementLabel: movementType === 'egreso' ? 'Egreso' : 'Ingreso',
    relayMode,
    localRelay: null,
    message,
    authorizationLabel: movementType === 'egreso'
      ? 'Egreso'
      : getAuthorizationLabel(authorized ? (result.authorizationType || null) : null),
    authorizationType: movementType === 'egreso' ? 'egreso' : (authorized ? result.authorizationType : result.authorizationType),
    name: result.personName,
    idNumber,
    denialReason: authorized ? null : denialReason,
    personId: result.personId,
    scanFormat,
    authMethod: scan.authMethod,
    relayTriggered,
    relayError,
    entryId: result.entryId,
    door: { id: door.id, name: door.name, airlockRole: door.airlockRole },
    airlock
  };

  const shouldTryRelay = shouldAttemptRelay({
    isGuardDesk,
    movementType,
    authorized,
    config,
    door
  });

  if (shouldTryRelay && relayMode === 'local') {
    // MODO LOCAL: la nube NO dispara el relé. Sólo confirma autorización y
    // devuelve los datos de conexión para que el bridge de la puerta lo abra
    // directo por la LAN (sin túnel público). El disparo físico ocurre allá.
    const relayConfig = buildRelayConfigForDoor(door, config);
    responsePayload.localRelay = buildLocalRelayPayload(relayConfig);
    responsePayload.relayTriggered = false;
    logAccessEvent({
      type: 'authorized',
      movementType: 'ingreso',
      idNumber,
      name: result.personName,
      entrySource: 'kiosk',
      entryId: result.entryId,
      username,
      reason: result.authorizationType,
      authorizationType: result.authorizationType,
      relayTriggered: false,
      relayMode: 'local',
      note: 'Relé delegado al bridge local de la puerta (no disparado desde la nube)',
      doorId: door.id,
      authMethod: scan.authMethod
    }).catch(logAccessEventFailure);
    profileMark('kiosk.localRelay.fireAndForgetLog');
  } else if (shouldTryRelay) {
    // MODO CLOUD (default): comportamiento actual — la nube dispara el relé.
    try {
      const openResult = await openDoor({
        doorId: door.id,
        username,
        personId: result.personId,
        entryId: result.entryId,
        authMethod: scan.authMethod,
        movementType: 'ingreso'
      });
      profileMark('kiosk.openDoor.cloudRelay');
      relayTriggered = true;
      relayConfirmed = openResult.relay?.confirmed === false ? false
        : (openResult.relay?.confirmed === true ? true : null);
      airlock = openResult.airlock || airlock;
      responsePayload.relayTriggered = true;
      responsePayload.relayConfirmed = relayConfirmed;
      responsePayload.airlock = airlock;
    } catch (err) {
      relayError = err.message;
      responsePayload.relayError = err.message;
      logAccessEvent({
        type: 'authorized',
        movementType: 'ingreso',
        idNumber,
        name: result.personName,
        entrySource: 'kiosk',
        entryId: result.entryId,
        username,
        reason: result.authorizationType,
        authorizationType: result.authorizationType,
        relayTriggered: false,
        relayError: err.message,
        doorId: door.id,
        authMethod: scan.authMethod
      }).catch(logAccessEventFailure);
      profileMark('kiosk.openDoor.cloudRelayError');
    }
  } else if (movementType === 'ingreso' && !authorized) {
    logAccessEvent({
      type: 'denied',
      movementType: 'ingreso',
      idNumber,
      name: result.personName,
      entrySource: 'kiosk',
      entryId: result.entryId,
      username,
      reason: denialReason,
      authorizationType: null,
      relayTriggered: false,
      doorId: door.id,
      authMethod: scan.authMethod
    }).catch(logAccessEventFailure);
    profileMark('kiosk.denied.fireAndForgetLog');
  }

  // Verificación visual opcional en ingreso principal (feature por cliente).
  if (
    authorized
    && movementType === 'ingreso'
    && config.identityVerificationAtMainEntry === true
    && door.isMainEntryDoor === true
  ) {
    const personDoc = resolvedPerson.person || scan.person || null;
    const photoDataUrl = personDoc?.photoDataUrl
      || result.photoDataUrl
      || scan.authorization?.photoDataUrl
      || null;
    logAccessEvent({
      type: 'identity_verification',
      movementType: 'ingreso',
      idNumber,
      name: result.personName,
      company: personDoc?.company || personDoc?.empresa || personDoc?.centroCosto || '',
      area: personDoc?.area || '',
      puesto: personDoc?.puesto || personDoc?.role || '',
      cuil: personDoc?.cuil || '',
      sex: personDoc?.sex || '',
      birthDate: personDoc?.birthDate || null,
      legajo: personDoc?.legajoNormalized || personDoc?.legajo || '',
      authorizationType: result.authorizationType || null,
      authorizationLabel: getAuthorizationLabel(result.authorizationType || null),
      // No embeber la foto acá (infla accessEvents y puede romper el poll).
      // live-alerts la resuelve por personId / DNI.
      personId: result.personId || personDoc?.id || null,
      hasPhoto: Boolean(photoDataUrl),
      entrySource: 'kiosk',
      entryId: result.entryId,
      username,
      doorId: door.id,
      doorName: door.name,
      authMethod: scan.authMethod
    }).catch(logAccessEventFailure);
    responsePayload.identityVerification = {
      required: true,
      photoAvailable: Boolean(photoDataUrl)
    };
  }

  if (result.entryId) {
    db.collection('entries').doc(result.entryId).update({
      relayTriggered,
      relayError,
      relayConfirmed,
      relayMode,
      doorId: door.id,
      doorName: door.name,
      authMethod: scan.authMethod,
      company: parsed.company || '',
      destination: parsed.destination || '',
      scanFormat,
      movementType
    }).catch((err) => {
      console.error('[accessControl] No se pudo actualizar entry de kiosk', err.message);
    });
    profileMark('kiosk.entryUpdate.fireAndForget');
  }

  profileFinish({
    ok: true,
    authorized,
    movementType,
    relayMode,
    personId: result.personId || null,
    entryId: result.entryId || null
  });
  return responsePayload;
});

const manualOpenDoor = async ({
  username,
  userId = null,
  reason = '',
  doorId = null,
  forceAirlock = false
} = {}) => {
  const { openDoor } = require('./doorController');
  return openDoor({
    doorId,
    username,
    userId,
    reason: reason || 'apertura_manual_guardia',
    manual: true,
    forceAirlock: forceAirlock === true,
    force: true,
    authMethod: 'manual'
  });
};

module.exports = {
  TOLERANCIA_MINUTOS,
  DEFAULT_ACCESS_CONTROL,
  getAccessControlConfig,
  resolvePersonForValidarAcceso,
  fetchPrimaryAuthorizations,
  fetchRangeAuthorizations,
  fetchAuthorizationsForPerson,
  writeAccessEntry,
  decidirAcceso,
  validarAcceso,
  evaluatePersonalAccess,
  triggerAccessIfAuthorized,
  manualOpenDoor,
  isRelayConfigured: (config = {}) =>
    Boolean(String(config.bridgeUrl || '').trim()) || Boolean(String(config.host || '').trim()),
  triggerRelay,
  logAccessEvent,
  processKioskScan
};
