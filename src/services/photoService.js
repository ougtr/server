const { run, get, all } = require('../db');
const { PHOTO_LABELS } = require('../constants');

const normalizePhotoLabel = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error('Libelle de photo invalide');
  const label = value.trim();
  if (!label) return null;
  if (!PHOTO_LABELS.includes(label)) throw new Error('Libelle de photo inconnu');
  return label;
};

const addPhotos = async ({ missionId, files, phase, label, uploadedBy, uploadedAt = new Date().toISOString() }) => {
  const saved = [];
  for (const file of files) {
    const storedPath = file.relativePath || file.filename;
    const inserted = await run(
      'INSERT INTO mission_photos (mission_id, fichier, phase, label, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)',
      [missionId, storedPath, phase, label || null, uploadedBy, uploadedAt]
    );
    saved.push({
      id: inserted.id,
      missionId,
      fichier: storedPath,
      phase,
      label: label || null,
      uploadedBy,
    });
  }
  return saved;
};

const listPhotosByMission = async (missionId) => {
  const rows = await all(
    `SELECT id, mission_id AS missionId, fichier, phase, label, uploaded_by AS uploadedBy, uploaded_at AS uploadedAt
     FROM mission_photos
     WHERE mission_id = ?
     ORDER BY uploaded_at DESC`,
    [missionId]
  );
  return rows.map((row) => ({
    ...row,
    url: `/uploads/${row.fichier}`,
  }));
};

const getPhotoById = (id) =>
  get(
    `SELECT id, mission_id AS missionId, fichier, phase, label, uploaded_by AS uploadedBy, uploaded_at AS uploadedAt
     FROM mission_photos
     WHERE id = ?`,
    [id]
  );

const deletePhoto = (id) => run('DELETE FROM mission_photos WHERE id = ?', [id]);

const updatePhotoLabel = async (id, missionId, label) => {
  await run('UPDATE mission_photos SET label = ? WHERE id = ? AND mission_id = ?', [
    normalizePhotoLabel(label), id, missionId,
  ]);
  return getPhotoById(id);
};

module.exports = {
  addPhotos,
  listPhotosByMission,
  getPhotoById,
  deletePhoto,
  updatePhotoLabel,
  normalizePhotoLabel,
};
