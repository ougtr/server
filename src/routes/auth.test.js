const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config');

const user = { id: 42, login: 'session-test', role: 'GESTIONNAIRE', password_hash: bcrypt.hashSync('test-password', 4) };
let deleted = false;
const servicePath = require.resolve('../services/userService');
require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true, exports: {
  getUserByLogin: async (login) => login === user.login ? user : null,
  getUserById: async (id) => !deleted && id === user.id ? user : null,
} };
let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/auth', require('./auth'));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/auth`;
});
after(() => new Promise((resolve) => server.close(resolve)));

test('login creates a session valid for twelve hours', async () => {
  const response = await fetch(`${base}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: user.login, password: 'test-password' }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  const payload = jwt.verify(data.token, JWT_SECRET);
  assert.equal(payload.exp - payload.iat, 12 * 3600);
});

test('refresh extends a still-valid session and reloads current user details', async () => {
  const token = jwt.sign({ id: user.id, login: 'old-login', role: 'AGENT', iat: Math.floor(Date.now() / 1000) - 7 * 3600 }, JWT_SECRET, { expiresIn: '8h' });
  const response = await fetch(`${base}/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const data = await response.json();
  const payload = jwt.verify(data.token, JWT_SECRET);
  assert.equal(payload.exp - payload.iat, 12 * 3600);
  assert.equal(payload.role, user.role);
  assert.equal(payload.login, user.login);
  assert.ok(payload.exp > jwt.decode(token).exp);
});

test('refresh refuses absent, expired or invalid authentication', async () => {
  const expired = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: -1 });
  for (const token of [null, 'invalid-token', expired]) {
    const response = await fetch(`${base}/refresh`, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} });
    assert.equal(response.status, 401);
  }
});

test('deleted accounts cannot renew their sessions', async () => {
  deleted = true;
  try {
    const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '1h' });
    const response = await fetch(`${base}/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 401);
  } finally {
    deleted = false;
  }
});
