const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const unzipper = require('unzipper');
const sharp = require('sharp');
const { createMissionPhotosZip } = require('./photoArchiveService');

let uploadDir;
const mission = { id: 42 };
const photos = [
  { id: 3, fichier: '42/apres.png', phase: 'apres' },
  { id: 1, fichier: '42/avant.jpg', phase: null },
  { id: 2, fichier: '42/en_cours.webp', phase: 'en_cours' },
];

before(async () => {
  uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mission-zip-'));
  await fs.mkdir(path.join(uploadDir, '42'));
  for (const photo of photos) {
    await sharp({ create: { width: 90, height: 60, channels: 3, background: '#7799aa' } })
      .toFile(path.join(uploadDir, photo.fichier));
  }
});
after(() => fs.rm(uploadDir, { recursive: true, force: true }));

const render = (archive) => new Promise((resolve, reject) => {
  const chunks = [];
  archive.on('data', (chunk) => chunks.push(chunk));
  archive.on('end', () => resolve(Buffer.concat(chunks)));
  archive.on('error', reject);
  archive.finalize().catch(reject);
});

test('global ZIP groups phases and preserves every image byte, format and filename uniqueness', async () => {
  const archive = await unzipper.Open.buffer(await render(await createMissionPhotosZip(mission, photos, null, uploadDir)));
  assert.deepEqual(archive.files.map((entry) => entry.path).sort(), [
    'Avant/1-avant.jpg', 'En cours/2-en_cours.webp', 'Apres/3-apres.png',
  ].sort());
  for (const entry of archive.files) {
    const photo = photos.find((item) => entry.path.includes(`/${item.id}-`));
    assert.deepEqual(await entry.buffer(), await fs.readFile(path.join(uploadDir, photo.fichier)));
  }
});

for (const [phase, folder, id] of [['avant', 'Avant', 1], ['en_cours', 'En cours', 2], ['apres', 'Apres', 3]]) {
  test(`ZIP phase ${phase} excludes other phases`, async () => {
    const archive = await unzipper.Open.buffer(await render(await createMissionPhotosZip(mission, photos, phase, uploadDir)));
    assert.equal(archive.files.length, 1);
    assert.ok(archive.files[0].path.startsWith(`${folder}/${id}-`));
  });
}

test('empty selections and invalid phases are rejected', async () => {
  await assert.rejects(createMissionPhotosZip(mission, [], null, uploadDir), { statusCode: 404 });
  await assert.rejects(createMissionPhotosZip(mission, [photos[0]], 'avant', uploadDir), { statusCode: 404 });
  await assert.rejects(createMissionPhotosZip(mission, photos, '../', uploadDir), { statusCode: 400 });
});

test('missing photos and attempts to read another mission fail before archive generation', async () => {
  for (const fichier of ['42/missing.jpg', '43/other.jpg', '../private/original.jpg']) {
    await assert.rejects(createMissionPhotosZip(mission, [{ id: 99, fichier, phase: 'avant' }], null, uploadDir), { statusCode: 422 });
  }
});

test('same basenames remain distinct in the same phase', async () => {
  await fs.mkdir(path.join(uploadDir, '42/other'));
  await fs.copyFile(path.join(uploadDir, '42/avant.jpg'), path.join(uploadDir, '42/other/avant.jpg'));
  const archive = await unzipper.Open.buffer(await render(await createMissionPhotosZip(mission, [
    photos[1], { id: 4, fichier: '42/other/avant.jpg', phase: 'avant' },
  ], 'avant', uploadDir)));
  assert.deepEqual(archive.files.map((entry) => entry.path).sort(), ['Avant/1-avant.jpg', 'Avant/4-avant.jpg']);
});
