'use strict';

/**
 * Cliente LAN controlador → hub (requests firmadas con lanSign) + reloj corregido.
 *
 * Contrato con el hub (scripts/edge/hub/lanServer.js):
 *   GET  /edge/config/head                → head firmado por la nube (404 NO_CONFIG si no tiene)
 *   GET  /edge/config/chunks?names=a,b    → { chunks:{ a:{v, hash, body}, ... } }
 *   POST /edge/events  { deviceId, configVersionApplied, status, events:[...] } → { ackSeq }
 *        (events vacío = heartbeat cada heartbeatMs: el hub lo usa como lastSeenAt)
 *        La respuesta viene firmada por el hub (lanSign.signAck): sin esa firma no se confirma nada.
 * La hora del hub solo se toma del `x-mss-time` cubierto por la firma del acuse; `Date` y un
 * `x-mss-time` suelto no mueven el reloj.
 */

const lanSign = require('../lib/lanSign');

class HubError extends Error {
  constructor(message, { status = 0, code = 'HUB_ERROR', data = null } = {}) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/**
 * Reloj del controlador: Date.now() corregido por el desfase medido contra el hub.
 * trusted: config `true/false`, o 'auto' = hay muestra reciente y |desfase| ≤ maxDriftMs.
 */
class EdgeClock {
  constructor({ trusted = 'auto', maxDriftMs = 120000, sampleMaxAgeMs = 6 * 3600 * 1000, systemNow = () => Date.now() } = {}) {
    this.mode = trusted;
    this.maxDriftMs = maxDriftMs;
    this.sampleMaxAgeMs = sampleMaxAgeMs;
    this.systemNow = systemNow;
    this.offsetMs = 0;
    this.sampledAt = null;
    this.lastRttMs = null;
  }

  now() {
    return this.systemNow() + this.offsetMs;
  }

  /** Muestra de la hora del hub. Se descartan muestras con RTT alto (> 2 s). */
  sample(serverTimeMs, sentAtMs, rttMs) {
    if (!Number.isFinite(serverTimeMs) || !Number.isFinite(sentAtMs) || !Number.isFinite(rttMs) || rttMs > 2000) return false;
    this.offsetMs = Math.round(serverTimeMs - (sentAtMs + rttMs / 2));
    this.sampledAt = this.systemNow();
    this.lastRttMs = rttMs;
    return true;
  }

  trusted() {
    if (this.mode === true) return true;
    if (this.mode === false) return false;
    if (this.sampledAt === null || this.systemNow() - this.sampledAt > this.sampleMaxAgeMs) return false;
    return Math.abs(this.offsetMs) <= this.maxDriftMs;
  }

  /** Calidad del reloj para el journal (`clockQ`). */
  quality() {
    if (this.mode === true) return 'config';
    if (this.trusted()) return 'synced';
    return this.sampledAt === null ? 'unsynced' : 'drift';
  }

  status() {
    return { mode: this.mode, offsetMs: this.offsetMs, sampledAt: this.sampledAt, rttMs: this.lastRttMs, trusted: this.trusted(), quality: this.quality() };
  }
}

/**
 * Una respuesta firmada vieja o retenida trae una hora del hub atrasada respecto del reloj monotónico
 * del controlador. Mientras haya una muestra vigente, no se aceptan retrocesos mayores a esto.
 */
const HUB_TIME_MAX_BACKSTEP_MS = 10 * 1000;
const DEFAULT_SAMPLE_MAX_AGE_MS = 6 * 3600 * 1000;

class HubClient {
  /**
   * @param {{url:string, deviceId:string, privateKey:any, hubDeviceId?:string, hubPublicKey?:any, clock?:EdgeClock,
   *          timeoutMs?:number, fetchFn?:Function, systemNow?:()=>number, monoNow?:()=>number}} opts
   *   hubDeviceId / hubPublicKey: hub enrolado (config.hub.deviceId / config.hub.publicKey). Sin clave no se
   *   acepta ningún acuse ni hora del hub.
   */
  constructor({
    url, deviceId, privateKey, hubDeviceId = null, hubPublicKey = null, clock = null, timeoutMs = 8000,
    fetchFn = globalThis.fetch, systemNow = () => Date.now(), monoNow = () => performance.now()
  }) {
    this.url = url ? String(url).replace(/\/+$/, '') : null;
    this.deviceId = deviceId;
    this.privateKey = privateKey;
    this.hubDeviceId = hubDeviceId;
    this.hubPublicKey = hubPublicKey;
    this.clock = clock;
    this.timeoutMs = timeoutMs;
    this.fetchFn = fetchFn;
    this.systemNow = systemNow;
    this.monoNow = monoNow;
    this.lastOkAt = null;
    this.lastError = null;
    this.hubTimeRef = null;
  }

  async send(method, pathAndQuery, body) {
    if (!this.url) throw new HubError('Hub no configurado', { code: 'HUB_NOT_CONFIGURED' });
    let res;
    const mono0 = this.monoNow();
    try {
      res = await lanSign.signedFetch(`${this.url}${pathAndQuery}`, {
        method, body, privateKey: this.privateKey, keyId: this.deviceId, timeoutMs: this.timeoutMs, fetchFn: this.fetchFn, now: this.systemNow
      });
    } catch (err) {
      this.lastError = err.message;
      throw new HubError(`Hub inalcanzable: ${err.message}`, { code: 'HUB_UNREACHABLE' });
    }
    const mono1 = this.monoNow();
    if (!res.ok) {
      const msg = (res.data && (res.data.message || res.data.error)) || `Hub respondió ${res.status}`;
      this.lastError = msg;
      throw new HubError(msg, { status: res.status, code: (res.data && res.data.code) || 'HUB_HTTP', data: res.data });
    }
    return { ...res, monoMid: (mono0 + mono1) / 2, monoRtt: mono1 - mono0 };
  }

  markOk() {
    this.lastOkAt = this.systemNow();
    this.lastError = null;
  }

  async request(method, pathAndQuery, body) {
    const res = await this.send(method, pathAndQuery, body);
    this.markOk();
    return res.data;
  }

  /** Muestra de reloj de un acuse ya verificado. Descarta horas del hub que retroceden (respuesta vieja). */
  sampleHubTime(timeMs, res) {
    if (!this.clock || timeMs === null || res.monoRtt > 2000) return false;
    const monoOffset = timeMs - res.monoMid;
    const maxAge = Number(this.clock.sampleMaxAgeMs) > 0 ? Number(this.clock.sampleMaxAgeMs) : DEFAULT_SAMPLE_MAX_AGE_MS;
    const ref = this.hubTimeRef && this.monoNow() - this.hubTimeRef.at <= maxAge ? this.hubTimeRef : null;
    if (ref && monoOffset < ref.maxOffset - HUB_TIME_MAX_BACKSTEP_MS) return false;
    if (!this.clock.sample(timeMs, res.sentAtMs, res.rttMs)) return false;
    this.hubTimeRef = { maxOffset: ref ? Math.max(ref.maxOffset, monoOffset) : monoOffset, at: this.monoNow() };
    return true;
  }

  /** Head firmado por la nube que el hub tiene aplicado; null si el hub todavía no tiene config (404 NO_CONFIG). */
  async getHead() {
    try {
      const data = await this.request('GET', '/edge/config/head');
      return data && data.head && !data.version ? data.head : data;
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** → { chunks: { name: {v, hash, body} } } */
  getChunks(names = []) {
    return this.request('GET', `/edge/config/chunks?names=${encodeURIComponent(names.join(','))}`);
  }

  /**
   * → { ...cuerpo, ackSeq } con ackSeq ya verificado contra la firma del hub enrolado.
   * Una respuesta 2xx sin acuse firmado válido lanza HUB_ACK_INVALID y no confirma nada.
   */
  async pushEvents(payload) {
    const res = await this.send('POST', '/edge/events', payload);
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const { ackSeqByDevice, ...rest } = data;
    const raw = data.ackSeq ?? (ackSeqByDevice && typeof ackSeqByDevice === 'object' ? ackSeqByDevice[this.deviceId] : undefined);
    const claimed = raw === undefined || raw === null ? 0 : Number(raw);
    const ack = lanSign.verifyAck({
      headers: res.headers, publicKey: this.hubPublicKey, hubDeviceId: this.hubDeviceId, controllerDeviceId: this.deviceId, ackSeq: claimed
    });
    if (!ack.ok) {
      const msg = `Respuesta del hub sin firma válida (${ack.code})`;
      this.lastError = msg;
      throw new HubError(msg, { status: res.status, code: 'HUB_ACK_INVALID' });
    }
    this.sampleHubTime(ack.timeMs, res);
    this.markOk();
    return { ...rest, ackSeq: ack.ackSeq };
  }
}

module.exports = { HubClient, HubError, EdgeClock, HUB_TIME_MAX_BACKSTEP_MS };
