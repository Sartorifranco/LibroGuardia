'use strict';

/**
 * Cliente LAN controlador → hub (requests firmadas con lanSign) + reloj corregido.
 *
 * Contrato con el hub (scripts/edge/hub/lanServer.js):
 *   GET  /edge/config/head                → head firmado por la nube (404 NO_CONFIG si no tiene)
 *   GET  /edge/config/chunks?names=a,b    → { chunks:{ a:{v, hash, body}, ... } }
 *   POST /edge/events  { deviceId, configVersionApplied, status, events:[...] } → { ackSeq }
 *        (events vacío = heartbeat cada heartbeatMs: el hub lo usa como lastSeenAt)
 * La hora del hub solo se toma de `x-mss-time` firmado por el hub (lanSign.signTimeHeaders, clave
 * config.hub.publicKey, equipo config.hub.deviceId) y solo en respuestas 2xx. `Date` y la hora sin firma no se usan.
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
const BACKSTEP_TOLERANCE_MS = 3000;

class EdgeClock {
  constructor({
    trusted = 'auto', maxDriftMs = 120000, sampleMaxAgeMs = 6 * 3600 * 1000, systemNow = () => Date.now(), monoNow = () => performance.now()
  } = {}) {
    this.mode = trusted;
    this.maxDriftMs = maxDriftMs;
    this.sampleMaxAgeMs = sampleMaxAgeMs;
    this.systemNow = systemNow;
    this.monoNow = monoNow;
    this.offsetMs = 0;
    this.sampledAt = null;
    this.lastRttMs = null;
    this.lastServerTimeMs = null;
    this.lastSampleMono = null;
    this.lastRejected = null;
  }

  now() {
    return this.systemNow() + this.offsetMs;
  }

  /**
   * Muestra de la hora del hub, ya verificada por firma. Se descartan (y queda la muestra anterior):
   * RTT alto (> 2 s), desfase mayor a maxDriftMs, y una hora del hub que retrocede respecto de la última
   * muestra vigente (respuesta firmada vieja reenviada).
   */
  sample(serverTimeMs, sentAtMs, rttMs) {
    if (!Number.isFinite(serverTimeMs) || !Number.isFinite(sentAtMs) || !Number.isFinite(rttMs) || rttMs < 0 || rttMs > 2000) return false;
    const offsetMs = Math.round(serverTimeMs - (sentAtMs + rttMs / 2));
    const reject = (reason) => {
      this.lastRejected = { reason, offsetMs, at: this.systemNow() };
      return false;
    };
    if (Math.abs(offsetMs) > this.maxDriftMs) return reject('drift');
    const current = this.sampledAt !== null && this.systemNow() - this.sampledAt <= this.sampleMaxAgeMs;
    if (current && this.lastServerTimeMs !== null) {
      const expected = this.lastServerTimeMs + (this.monoNow() - this.lastSampleMono);
      if (serverTimeMs <= this.lastServerTimeMs || serverTimeMs < expected - BACKSTEP_TOLERANCE_MS) return reject('backstep');
    }
    this.offsetMs = offsetMs;
    this.sampledAt = this.systemNow();
    this.lastRttMs = rttMs;
    this.lastServerTimeMs = serverTimeMs;
    this.lastSampleMono = this.monoNow();
    this.lastRejected = null;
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
    return this.sampledAt === null && this.lastRejected === null ? 'unsynced' : 'drift';
  }

  status() {
    return {
      mode: this.mode, offsetMs: this.offsetMs, sampledAt: this.sampledAt, rttMs: this.lastRttMs, trusted: this.trusted(), quality: this.quality(),
      lastRejected: this.lastRejected
    };
  }
}

class HubClient {
  /**
   * @param {{url:string, deviceId:string, privateKey:any, hubDeviceId?:string, hubPublicKey?:any, clock?:EdgeClock,
   *   timeoutMs?:number, fetchFn?:Function, systemNow?:()=>number}} opts
   */
  constructor({
    url, deviceId, privateKey, hubDeviceId = null, hubPublicKey = null, clock = null, timeoutMs = 8000, fetchFn = globalThis.fetch,
    systemNow = () => Date.now()
  }) {
    this.url = url ? String(url).replace(/\/+$/, '') : null;
    this.deviceId = deviceId;
    this.privateKey = privateKey;
    this.timeKey = hubDeviceId && hubPublicKey ? { deviceId: hubDeviceId, publicKey: hubPublicKey } : null;
    this.clock = clock;
    this.timeoutMs = timeoutMs;
    this.fetchFn = fetchFn;
    this.systemNow = systemNow;
    this.lastOkAt = null;
    this.lastError = null;
  }

  async request(method, pathAndQuery, body) {
    if (!this.url) throw new HubError('Hub no configurado', { code: 'HUB_NOT_CONFIGURED' });
    let res;
    try {
      res = await lanSign.signedFetch(`${this.url}${pathAndQuery}`, {
        method, body, privateKey: this.privateKey, keyId: this.deviceId, timeoutMs: this.timeoutMs, fetchFn: this.fetchFn, now: this.systemNow,
        timeKey: this.timeKey
      });
    } catch (err) {
      this.lastError = err.message;
      throw new HubError(`Hub inalcanzable: ${err.message}`, { code: 'HUB_UNREACHABLE' });
    }
    if (!res.ok) {
      const msg = (res.data && (res.data.message || res.data.error)) || `Hub respondió ${res.status}`;
      this.lastError = msg;
      throw new HubError(msg, { status: res.status, code: (res.data && res.data.code) || 'HUB_HTTP', data: res.data });
    }
    if (this.clock && res.verifiedTimeMs !== null) this.clock.sample(res.verifiedTimeMs, res.sentAtMs, res.rttMs);
    this.lastOkAt = this.systemNow();
    this.lastError = null;
    return res.data;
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

  pushEvents(payload) {
    return this.request('POST', '/edge/events', payload);
  }
}

module.exports = { HubClient, HubError, EdgeClock };
