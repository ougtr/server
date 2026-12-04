const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sharp = require('sharp');
const jwt = require('jsonwebtoken');

let root;
let server;
let base;
let image;
let db;
let all;
let secret;
let validLabel;
const auth = (role = 'GESTIONNAIRE', id = 1) => ({ Authorization: `Bearer ${jwt.sign({ id, role }, secret)}` });
const upload = (count, label, headers = auth()) => {
  const form = new FormData();
  form.set('phase', 'en_cours');
  if (label !== undefined) form.set('label', label);
  for (let i = 0; i < count; i++) form.append('photos', new Blob([image], { type: 'image/png' }), `photo-${i}.png`);
  return fetch(`${base}/42/photos`, { method: 'POST', headers, body: form });
};
const patch = (photoId, body, headers = auth(), missionId = 42) => fetch(`${base}/${missionId}/photos/${photoId}`, {
  method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'mission-photos-http-'));
  process.env.DB_PATH = ':memory:';
  process.env.UPLOAD_DIR = path.join(root, 'uploads');
  process.env.PHOTO_WATERMARK_DIR = path.join(root, 'private');
  const database = require('../db');
  db = database.db;
  all = database.all;
  await database.run(`CREATE TABLE mission_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mission_id INTEGER, fichier TEXT, phase TEXT,
    label TEXT, uploaded_by INTEGER, uploaded_at TEXT
  )`);
  const missions = require('../services/missionService');
  missions.getMissionById = async (id) => [42, 43].includes(Number(id)) ? { id: Number(id), agentId: 7, statut: 'en_cours' } : null;
  secret = require('../config').JWT_SECRET;
  validLabel = require('../constants').PHOTO_LABELS[0];
  image = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#7799aa' } }).png().toBuffer();
  const app = express();
  app.use(express.json());
  app.use('/missions', require('./missions'));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/missions`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => db.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
});

test('upload accepts omitted or empty labels and stores them as NULL', async () => {
  for (const label of [undefined, '', '   ']) assert.equal((await upload(1, label)).status, 201);
  const rows = await all('SELECT label FROM mission_photos');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.label === null));
});

test('server accepts 40 photos and refuses 41 while cleaning up rejected files', async () => {
  const response = await upload(40, '');
  assert.equal(response.status, 201);
  const beforeCount = (await fs.readdir(path.join(root, 'uploads/42'))).length;
  assert.equal((await upload(41, '')).status, 400);
  assert.equal((await fs.readdir(path.join(root, 'uploads/42'))).length, beforeCount);
});

test('individual labels may be set and cleared without changing image bytes', async () => {
  const [photo] = await all('SELECT id, fichier FROM mission_photos LIMIT 1');
  const filePath = path.join(root, 'uploads', photo.fichier);
  const before = await fs.readFile(filePath);
  let response = await patch(photo.id, { label: validLabel });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).label, validLabel);
  response = await patch(photo.id, { label: '' }, auth('AGENT', 7));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).label, null);
  assert.deepEqual(await fs.readFile(filePath), before);
  assert.equal((await patch(photo.id, { label: 'Unknown' })).status, 400);
  assert.equal((await patch(photo.id, {})).status, 400);
});

test('photo changes enforce authentication, mission ownership and edit roles', async () => {
  const [photo] = await all('SELECT id FROM mission_photos LIMIT 1');
  assert.equal((await patch(photo.id, { label: '' }, {})).status, 401);
  assert.equal((await patch(photo.id, { label: '' }, auth('AGENT', 8))).status, 403);
  assert.equal((await patch(photo.id, { label: '' }, auth('LECTEUR'))).status, 403);
  assert.equal((await patch(photo.id, { label: '' }, auth(), 43)).status, 404);
  assert.equal((await upload(1, '', auth('LECTEUR'))).status, 403);
});

test('unknown upload labels are rejected without leaving files behind', async () => {
  const beforeCount = (await fs.readdir(path.join(root, 'uploads/42'))).length;
  assert.equal((await upload(1, 'Unknown')).status, 400);
  assert.equal((await fs.readdir(path.join(root, 'uploads/42'))).length, beforeCount);
});
