const fs = require('fs/promises');
const path = require('path');
const archiver = require('archiver');
const { UPLOAD_DIR } = require('../config');

const PHASES = [
  { value: 'avant', folder: 'Avant' },
  { value: 'en_cours', folder: 'En cours' },
  { value: 'apres', folder: 'Apres' },
];

const within = (directory, filename) => {
  const relative = path.relative(directory, filename);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

const createMissionPhotosZip = async (mission, photos, phase = null, uploadDir = UPLOAD_DIR) => {
  if (phase !== null && !PHASES.some((item) => item.value === phase)) {
    const error = new Error('Phase de photos invalide');
    error.statusCode = 400;
    throw error;
  }
  const entries = PHASES.filter((item) => !phase || item.value === phase).flatMap((item) =>
    photos.filter((photo) => (photo.phase || 'avant') === item.value).map((photo) => ({ photo, folder: item.folder }))
  );
  if (!entries.length) {
    const error = new Error('Aucune photo disponible pour cette selection');
    error.statusCode = 404;
    throw error;
  }

  const root = path.resolve(uploadDir);
  const missionDir = path.join(root, String(mission.id));
  // Check every source before sending headers, avoiding successful but incomplete downloads.
  for (const entry of entries) {
    const source = path.resolve(root, String(entry.photo.fichier).replace(/\\/g, '/'));
    try {
      if (!within(missionDir, source)) throw new Error('Chemin de photo invalide');
      const realSource = await fs.realpath(source);
      const realRoot = await fs.realpath(root);
      if (!within(path.join(realRoot, String(mission.id)), realSource)) throw new Error('Chemin de photo invalide');
      const stat = await fs.stat(realSource);
      if (!stat.isFile()) throw new Error('Le chemin ne correspond pas a un fichier');
      await fs.access(realSource, fs.constants.R_OK);
      entry.source = realSource;
    } catch (cause) {
      const error = new Error(`Photo ${entry.photo.id} introuvable ou inaccessible. Le ZIP ne peut pas etre genere.`);
      error.statusCode = 422;
      throw error;
    }
    const basename = path.basename(source).replace(/[^a-zA-Z0-9._-]/g, '_');
    const extension = path.extname(basename);
    const stem = path.basename(basename, extension).slice(0, 150);
    entry.name = `${entry.folder}/${entry.photo.id}-${stem}${extension}`;
  }

  // Images are already compressed: stream their exact bytes without re-encoding.
  const archive = archiver('zip', { store: true });
  archive.on('warning', (error) => archive.destroy(error));
  for (const entry of entries) archive.file(entry.source, { name: entry.name });
  return archive;
};

module.exports = { createMissionPhotosZip };
