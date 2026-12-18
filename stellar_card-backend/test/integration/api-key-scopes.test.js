// Integration tests for API key scopes (#629) on the /v1/orders routes.
//
// Mounts the real orders router behind the real API key middleware in a
// minimal Express app. The full app (src/app.js) cannot load on main because
// src/routes/index.js mounts a missing cards router, so this test does not
// depend on it.

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const supertest = require('supertest');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const db = require('../../src/db');
const auth = require('../../src/middleware/auth');
const ordersRouter = require('../../src/api/orders');
const { generateApiKey, extractKeyPrefix } = require('../../src/lib/api-key');

const app = express();
app.use(express.json());
app.use('/v1', auth);
app.use('/v1/orders', ordersRouter);
const request = supertest(app);

async function createKey(scopes) {
  const rawKey = generateApiKey();
  const id = uuidv4();
  db.prepare(
    `INSERT INTO api_keys (id, key_hash, key_prefix, label, webhook_secret, enabled, suspended, scopes)
     VALUES (?, ?, ?, ?, ?, 1, 0, ?)`,
  ).run(
    id,
    await bcrypt.hash(rawKey, 4),
    extractKeyPrefix(rawKey),
    'scope-test',
    `whsec_${crypto.randomBytes(16).toString('hex')}`,
    scopes === undefined ? null : scopes === null ? null : JSON.stringify(scopes),
  );
  return rawKey;
}

describe('API key scopes on /v1/orders', () => {
  it('rejects order creation with a key that lacks orders:create', async () => {
    const key = await createKey(['orders:read']);
    const res = await request.post('/v1/orders').set('X-Api-Key', key).send({});
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'INSUFFICIENT_SCOPE');
    assert.equal(res.body.required_scope, 'orders:create');
  });

  it('rejects order reads with a key that lacks orders:read', async () => {
    const key = await createKey(['orders:create']);
    const res = await request.get('/v1/orders').set('X-Api-Key', key);
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'INSUFFICIENT_SCOPE');
    assert.equal(res.body.required_scope, 'orders:read');
  });

  it('allows order reads with orders:read', async () => {
    const key = await createKey(['orders:read']);
    const res = await request.get('/v1/orders').set('X-Api-Key', key);
    assert.notEqual(res.status, 403);
  });

  it('allows a legacy key with a NULL scopes column full access', async () => {
    const key = await createKey(null);
    const res = await request.get('/v1/orders').set('X-Api-Key', key);
    assert.notEqual(res.status, 403);
  });

  it('fails closed when the stored scopes JSON is corrupt', async () => {
    const rawKey = generateApiKey();
    db.prepare(
      `INSERT INTO api_keys (id, key_hash, key_prefix, label, webhook_secret, enabled, suspended, scopes)
       VALUES (?, ?, ?, ?, ?, 1, 0, ?)`,
    ).run(
      uuidv4(),
      await bcrypt.hash(rawKey, 4),
      extractKeyPrefix(rawKey),
      'corrupt',
      'whsec_x',
      '{broken',
    );
    const res = await request.get('/v1/orders').set('X-Api-Key', rawKey);
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'INSUFFICIENT_SCOPE');
  });

  it('migration 36 adds the scopes column', () => {
    const cols = db.prepare(`PRAGMA table_info(api_keys)`).all().map((c) => c.name);
    assert.ok(cols.includes('scopes'));
  });
});
