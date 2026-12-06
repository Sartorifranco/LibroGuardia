'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const lanSign = require('./lanSign');
const configSeal = require('./configSeal');

const rawSpki = (key) => key.export({ format: 'der', type: 'spki' }).toString('hex');

describe('configSeal: config sellada a la clave del equipo', () => {
  it('la X25519 derivada de la privada coincide con la convertida desde la pública', () => {
    for (let i = 0; i < 25; i += 1) {
      const k = lanSign.generateKeyPair();
      const fromPriv = crypto.createPublicKey(configSeal.x25519PrivateFromEd25519(k.privateKeyPem));
      assert.equal(rawSpki(fromPriv), rawSpki(configSeal.x25519PublicFromEd25519(k.publicKeyRaw)));
    }
  });

  it('solo el equipo destinatario abre el sobre, y nada del contenido viaja en claro', () => {
    const ctl = lanSign.generateKeyPair();
    const other = lanSign.generateKeyPair();
    const payload = { chunks: { secrets: { body: { secrets: { credentialKey: 'PLACEHOLDER_KEY' } } } } };
    const env = configSeal.seal(payload, { publicKey: ctl.publicKeyRaw, deviceId: 'ctl-a' });
    assert.ok(!JSON.stringify(env).includes('PLACEHOLDER_KEY'));
    assert.deepEqual(configSeal.open(env, { privateKey: ctl.privateKeyPem, deviceId: 'ctl-a' }), payload);
    assert.throws(() => configSeal.open(env, { privateKey: other.privateKeyPem, deviceId: 'ctl-a' }));
    assert.throws(() => configSeal.open({ ...env, kid: 'ctl-b' }, { privateKey: ctl.privateKeyPem, deviceId: 'ctl-b' }));
    const ct = Buffer.from(env.ct, 'base64');
    ct[0] ^= 1;
    assert.throws(() => configSeal.open({ ...env, ct: ct.toString('base64') }, { privateKey: ctl.privateKeyPem, deviceId: 'ctl-a' }));
  });

  it('cada sobre usa una clave efímera nueva', () => {
    const ctl = lanSign.generateKeyPair();
    const a = configSeal.seal({ x: 1 }, { publicKey: ctl.publicKeyRaw, deviceId: 'ctl-a' });
    const b = configSeal.seal({ x: 1 }, { publicKey: ctl.publicKeyRaw, deviceId: 'ctl-a' });
    assert.notEqual(a.epk, b.epk);
    assert.notEqual(a.ct, b.ct);
  });
});
