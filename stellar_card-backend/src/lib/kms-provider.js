// @ts-check
// KMS envelope-encryption provider abstraction.

const crypto = require('crypto');

const DEK_BYTES = 32;
const WRAP_IV_BYTES = 12;
const WRAP_TAG_BYTES = 16;

function b64(value) {
  return Buffer.isBuffer(value) ? value.toString('base64url') : Buffer.from(value).toString('base64url');
}

function unb64(value) {
  return Buffer.from(String(value), 'base64url');
}

class LocalKmsProvider {
  constructor(options = {}) {
    const masterHex =
      options.masterKeyHex ||
      process.env.LOCAL_KMS_MASTER_KEY ||
      process.env.CARDS402_KMS_MASTER_KEY ||
      process.env.CARDS402_SECRET_BOX_KEY ||
      process.env.VCC_TOKEN_KEY;
    if (!masterHex || !/^[0-9a-fA-F]{64}$/.test(masterHex)) {
      throw new Error(
        'LocalKmsProvider: LOCAL_KMS_MASTER_KEY or CARDS402_KMS_MASTER_KEY must be a 64-character hex key',
      );
    }
    this.keyId = options.keyId || process.env.KMS_KEY_ID || 'local-master';
    this.version = String(options.keyVersion || process.env.KMS_KEY_VERSION || '1');
    this.masterKey = Buffer.from(masterHex, 'hex');
  }

  async generateDataKey() {
    return { plaintextKey: crypto.randomBytes(DEK_BYTES), keyId: this.keyId, version: this.version };
  }

  async wrapKey(plaintextKey) {
    const iv = crypto.randomBytes(WRAP_IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv, { authTagLength: WRAP_TAG_BYTES });
    const ciphertext = Buffer.concat([cipher.update(plaintextKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext: b64(Buffer.concat([iv, tag, ciphertext])),
      keyId: this.keyId,
      version: this.version,
    };
  }

  async unwrapKey(wrappedKey) {
    const blob = unb64(wrappedKey);
    if (blob.length < WRAP_IV_BYTES + WRAP_TAG_BYTES + 1) {
      throw new Error('LocalKmsProvider: malformed wrapped data key');
    }
    const iv = blob.subarray(0, WRAP_IV_BYTES);
    const tag = blob.subarray(WRAP_IV_BYTES, WRAP_IV_BYTES + WRAP_TAG_BYTES);
    const ciphertext = blob.subarray(WRAP_IV_BYTES + WRAP_TAG_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, iv, {
      authTagLength: WRAP_TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  async encrypt(plaintextKey) {
    return this.wrapKey(plaintextKey);
  }

  async decrypt(wrappedKey) {
    return this.unwrapKey(wrappedKey);
  }
}

class AwsKmsProvider {
  constructor(options = {}) {
    this.client = options.client;
    this.keyId = options.keyId || process.env.AWS_KMS_KEY_ID || process.env.KMS_KEY_ID;
    this.version = String(options.keyVersion || process.env.KMS_KEY_VERSION || '1');
    if (!this.keyId) throw new Error('AwsKmsProvider: AWS_KMS_KEY_ID or KMS_KEY_ID is required');
  }

  async generateDataKey() {
    if (!this.client) throw new Error('AwsKmsProvider: AWS SDK client is not configured');
    if (typeof this.client.generateDataKey === 'function') {
      const result = await this.client.generateDataKey({
        KeyId: this.keyId,
        KeySpec: 'AES_256',
      });
      const plaintext = result.Plaintext || result.plaintext;
      const ciphertext = result.CiphertextBlob || result.ciphertextBlob;
      return { plaintextKey: unb64(plaintext), wrappedKey: b64(ciphertext), keyId: this.keyId, version: this.version };
    }
    throw new Error('AwsKmsProvider: client.generateDataKey is not available');
  }

  async encrypt(plaintextKey) {
    if (!this.client) throw new Error('AwsKmsProvider: AWS SDK client is not configured');
    if (typeof this.client.encrypt === 'function') {
      const result = await this.client.encrypt({ KeyId: this.keyId, Plaintext: plaintextKey });
      return {
        ciphertext: b64(result.CiphertextBlob || result.ciphertextBlob),
        keyId: this.keyId,
        version: this.version,
      };
    }
    throw new Error('AwsKmsProvider: client.encrypt is not available');
  }

  async decrypt(wrappedKey) {
    if (!this.client) throw new Error('AwsKmsProvider: AWS SDK client is not configured');
    if (typeof this.client.decrypt === 'function') {
      const result = await this.client.decrypt({ CiphertextBlob: unb64(wrappedKey) });
      return unb64(result.Plaintext || result.plaintext);
    }
    throw new Error('AwsKmsProvider: client.decrypt is not available');
  }
}

class GcpKmsProvider {
  constructor(options = {}) {
    this.client = options.client;
    this.keyId = options.keyId || process.env.GCP_KMS_KEY_ID || process.env.KMS_KEY_ID;
    this.version = String(options.keyVersion || process.env.KMS_KEY_VERSION || '1');
    if (!this.keyId) throw new Error('GcpKmsProvider: GCP_KMS_KEY_ID or KMS_KEY_ID is required');
  }

  async encrypt(plaintextKey) {
    if (!this.client) throw new Error('GcpKmsProvider: GCP KMS client is not configured');
    if (typeof this.client.encrypt === 'function') {
      const result = await this.client.encrypt({ name: this.keyId, plaintext: b64(plaintextKey) });
      return { ciphertext: result.ciphertext || result.Ciphertext, keyId: this.keyId, version: this.version };
    }
    throw new Error('GcpKmsProvider: client.encrypt is not available');
  }

  async decrypt(wrappedKey) {
    if (!this.client) throw new Error('GcpKmsProvider: GCP KMS client is not configured');
    if (typeof this.client.decrypt === 'function') {
      const result = await this.client.decrypt({ name: this.keyId, ciphertext: wrappedKey });
      return unb64(result.plaintext || result.Plaintext);
    }
    throw new Error('GcpKmsProvider: client.decrypt is not available');
  }
}

function createKmsProvider(options = {}) {
  const type = String(options.provider || process.env.KMS_PROVIDER || 'local').trim().toLowerCase();
  if (type === 'aws') return new AwsKmsProvider(options);
  if (type === 'gcp' || type === 'google') return new GcpKmsProvider(options);
  if (type === 'local') return new LocalKmsProvider(options);
  throw new Error(`createKmsProvider: unsupported provider '${type}'`);
}

module.exports = {
  LocalKmsProvider,
  AwsKmsProvider,
  GcpKmsProvider,
  createKmsProvider,
  b64,
  unb64,
};
