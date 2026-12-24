require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const secretBox = require('../../src/lib/secret-box');

describe('KMS envelope encryption', () => {
  it('seals and opens a local envelope with a mock provider', async () => {
    secretBox.clearDekCache();
    const wrapped = new Map();
    const mockProvider = {
      name: 'mock',
      version: '7',
      async generateDataKey() {
        return {
          plaintextKey: crypto.randomBytes(32),
          keyId: 'mock-key',
          version: '7',
        };
      },
      async encrypt(dek) {
        const wrappedKey = `wrapped-${crypto.randomBytes(8).toString('hex')}`;
        wrapped.set(wrappedKey, Buffer.from(dek));
        return { ciphertext: wrappedKey, keyId: 'mock-key', version: '7' };
      },
      async decrypt(wrappedKey) {
        const dek = wrapped.get(wrappedKey);
        if (!dek) throw new Error('unknown wrapped key');
        return Buffer.from(dek);
      },
    };

    const sealed = await secretBox.sealEnvelope('card secret', {
      providerObject: mockProvider,
      keyVersion: '7',
    });
    assert.match(sealed, /^kms:7:mock:/);
    assert.equal(await secretBox.openEnvelope(sealed, { providerObject: mockProvider }), 'card secret');
  });

  it('uses cached DEKs without calling KMS unwrap twice', async () => {
    secretBox.clearDekCache();
    let unwraps = 0;
    const mockProvider = {
      name: 'cache-mock',
      version: '3',
      async generateDataKey() {
        return { plaintextKey: crypto.randomBytes(32), wrappedKey: 'wrapped-dek', version: '3' };
      },
      async encrypt() {
        return { ciphertext: 'wrapped-dek', version: '3' };
      },
      async decrypt() {
        unwraps++;
        return crypto.randomBytes(32);
      },
    };

    const sealed = await secretBox.sealEnvelope('cached secret', { providerObject: mockProvider });
    await secretBox.openEnvelope(sealed, { providerObject: mockProvider });
    await secretBox.openEnvelope(sealed, { providerObject: mockProvider });
    assert.equal(unwraps, 0);
  });

  it('passes through plaintext and rejects malformed envelopes', async () => {
    assert.equal(await secretBox.openEnvelope('legacy plaintext'), 'legacy plaintext');
    await assert.rejects(
      secretBox.openEnvelope('kms:v1:local:bad:bad:bad'),
      /malformed KMS envelope/,
    );
  });
});
