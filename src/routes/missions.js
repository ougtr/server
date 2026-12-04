const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { pipeline } = require('stream/promises');
const { authenticate, authorizeRoles } = require('../middleware/auth');
const missionService = require('../services/missionService');
const { addPhotos, listPhotosByMission, getPhotoById, deletePhoto, updatePhotoLabel, normalizePhotoLabel } = require('../services/photoService');
const {
  addDocuments,
  listDocumentsByMission,
  getDocumentById,
  deleteDocument,
} = require('../services/documentService');
const {
  listDamagesByMission,
  addDamage,
  updateDamage,
  deleteDamage,
  getDamageById,
} = require('../services/damageService');
const { listLaborsByMission, saveLabors } = require('../services/laborService');
const { optimizeUploadedPhoto } = require('../services/imageOptimizationService');
const { ROLES, MISSION_STATUSES, PHOTO_PHASES, PHOTO_LABELS } = require('../constants');
const { UPLOAD_DIR } = require('../config');
const { createMissionReport } = require('../services/reportService');
const { createMissionPhotoReport } = require('../services/photoReportService');
const { createMissionPhotosZip } = require('../services/photoArchiveService');
const { createMissionHonorairesReport } = require('../services/honorairesReportService');
const {
  createMissionPreliminaryContradictoireReport,
} = require('../services/preliminaryContradictoireReportService');
const { createMissionDamageNoticeReport } = require('../services/damageNoticeReportService');
const { createMissionsExport } = require('../services/missionExportService');

const router = express.Router();

const ALLOWED_DOCUMENT_EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.txt']);
const ALLOWED_DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const missionDir = path.join(UPLOAD_DIR, req.params.id);
    fs.mkdirSync(missionDir, { recursive: true });
    cb(null, missionDir);
  },
  filename: (req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_');
    cb(null, `mission-${req.params.id}-${Date.now()}-${randomUUID()}-${safeName}`);
  },
});

const upload = multer({ storage });
const documentUpload = multer({ storage });

const isAllowedDocumentFile = (file) => {
  const extension = path.extname(file.originalname || '').toLowerCase();
  return ALLOWED_DOCUMENT_EXTENSIONS.has(extension) || ALLOWED_DOCUMENT_MIME_TYPES.has(file.mimetype);
};

const cleanupUploadedFiles = (files = []) => {
  files.forEach((file) => {
    const filePath = file?.path;
    if (!filePath) {
      return;
    }
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('Impossible de supprimer un fichier temporaire', error);
      }
    }
  });
};

const photoUpload = upload.array('photos', 40);
const receiveMissionPhotos = (req, res, next) => {
  if (!canEditMission(req)) return res.status(403).json({ message: 'Acces refuse' });
  photoUpload(req, res, (error) => {
    if (!error) return next();
    cleanupUploadedFiles(req.files);
    res.status(400).json({ message: error.code === 'LIMIT_UNEXPECTED_FILE' || error.code === 'LIMIT_FILE_COUNT'
      ? 'Vous pouvez envoyer au maximum 40 photos a la fois.' : 'Envoi des photos invalide' });
  });
};

const sanitizeFilename = (value) => String(value).replace(/[^a-zA-Z0-9.\-_]/g, '_');

const renderPdfToBuffer = (doc) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });

const archiveGeneratedPdf = async ({ missionId, filename, buffer, uploadedBy }) => {
  const missionDir = path.join(UPLOAD_DIR, String(missionId));
  fs.mkdirSync(missionDir, { recursive: true });
  const storedFilename = `generated-${Date.now()}-${sanitizeFilename(filename)}`;
  const relativePath = `${missionId}/${storedFilename}`;
  const absolutePath = path.join(missionDir, storedFilename);

  fs.writeFileSync(absolutePath, buffer);

  await addDocuments({
    missionId,
    files: [
      {
        relativePath,
        originalName: filename,
        mimeType: 'application/pdf',
      },
    ],
    uploadedBy,
  });
};

const sendGeneratedPdf = async (res, { missionId, filename, doc, uploadedBy }) => {
  const buffer = await renderPdfToBuffer(doc);
  await archiveGeneratedPdf({
    missionId,
    filename,
    buffer,
    uploadedBy,
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
};

const sendPdfWithoutArchive = async (res, { filename, doc }) => {
  const buffer = await renderPdfToBuffer(doc);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
};

router.use(authenticate);

const loadMissionForUser = async (req, res, next) => {
  try {
    const mission = await missionService.getMissionById(req.params.id);
    if (!mission) {
      return res.status(404).json({ message: 'Mission introuvable' });
    }

    if (req.user.role === ROLES.AGENT && mission.agentId !== req.user.id) {
      return res.status(403).json({ message: 'Acces refuse' });
    }

    req.mission = mission;
    next();
  } catch (error) {
    next(error);
  }
};

const canEditMission = (req) => {
  if (req.user.role === ROLES.GESTIONNAIRE) {
    return true;
  }
  if (req.user.role === ROLES.AGENT && req.mission && req.mission.agentId === req.user.id) {
    return true;
  }
  return false;
};

router.get('/', async (req, res) => {
  const { statut, agentId, fromDate, toDate, keyword, regle } = req.query;
  const trimmedKeyword = typeof keyword === 'string' ? keyword.trim() : '';

  if (trimmedKeyword && trimmedKeyword.length < 3) {
    return res.status(400).json({ message: 'Le mot-cle doit contenir au moins 3 caracteres' });
  }

  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const requestedPageSize = Math.max(parseInt(req.query.pageSize, 10) || 10, 1);
  const pageSize = Math.min(requestedPageSize, 100);

  try {
    const result = await missionService.listMissions({
      role: req.user.role,
      userId: req.user.id,
      filters: {
        statut,
        agentId,
        fromDate,
        toDate,
        regle,
        keyword: trimmedKeyword || undefined,
      },
      pagination: { page, pageSize },
    });
    res.json({
      ...result,
      statuses: MISSION_STATUSES,
      photoLabels: PHOTO_LABELS,
    });
  } catch (error) {
    res.status(500).json({ message: 'Impossible de recuperer les missions' });
  }
});

router.get('/export', async (req, res) => {
  try {
    const missions = await missionService.listMissionsForExport({
      role: req.user.role,
      userId: req.user.id,
    });
    const workbookBuffer = await createMissionsExport(missions);
    const date = new Date().toISOString().slice(0, 10);
    const filename = `export-missions-${date}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(workbookBuffer));
  } catch (error) {
    console.error('Erreur export missions Excel', error);
    res.status(500).json({ message: "Impossible de generer l'export des missions" });
  }
});

router.get('/:id/photos-archive', loadMissionForUser, async (req, res) => {
  try {
    const phase = req.query.phase === undefined ? null : req.query.phase;
    const photos = await listPhotosByMission(req.mission.id);
    const archive = await createMissionPhotosZip(req.mission, photos, phase);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="photos-mission-${req.mission.id}-${phase || 'toutes'}.zip"`);
    const download = pipeline(archive, res);
    archive.finalize().catch((error) => archive.destroy(error));
    await download;
  } catch (error) {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    console.error('Erreur ZIP photos', error);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Impossible de generer le ZIP des photos',
    });
  }
});

router.get('/:id/photos-report', loadMissionForUser, async (req, res) => {
  const phase = req.query.phase === undefined ? null : req.query.phase;
  if (phase !== null && !PHOTO_PHASES.includes(phase)) {
    return res.status(400).json({ message: 'Phase de photos invalide' });
  }
  try {
    const photos = await listPhotosByMission(req.mission.id);
    const doc = await createMissionPhotoReport(req.mission, photos, phase);
    await sendPdfWithoutArchive(res, {
      filename: `photos-mission-${req.mission.id}-${phase || 'toutes'}.pdf`,
      doc,
    });
  } catch (error) {
    console.error('Erreur PDF photos', error);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Impossible de generer le PDF des photos',
    });
  }
});

router.get('/:id/report', loadMissionForUser, async (req, res) => {
  try {
    const [damages, labors] = await Promise.all([
      listDamagesByMission(req.params.id),
      listLaborsByMission(req.params.id),
    ]);
    const doc = createMissionReport(req.mission, damages, labors);
    const filename = `rapport-mission-${req.mission.id}.pdf`;
    await sendPdfWithoutArchive(res, {
      filename,
      doc,
    });
  } catch (error) {
    console.error('Erreur rapport PDF', error);
    res.status(500).json({ message: 'Impossible de generer le rapport' });
  }
});

router.get('/:id/honoraires-report', loadMissionForUser, async (req, res) => {
  try {
    const doc = createMissionHonorairesReport(req.mission, {
      honoraires: req.query.honoraires,
      photos: req.query.photos,
      deplacement: req.query.deplacement,
    });
    const filename = `note-honoraires-mission-${req.mission.id}.pdf`;
    await sendPdfWithoutArchive(res, {
      filename,
      doc,
    });
  } catch (error) {
    console.error('Erreur note honoraires PDF', error);
    res.status(500).json({ message: 'Impossible de generer la note dhonoraires' });
  }
});

router.post('/:id/preliminary-contradictoire-report', loadMissionForUser, async (req, res) => {
  try {
    const doc = createMissionPreliminaryContradictoireReport(req.mission, req.body || {});
    const filename = `rapport-preliminaire-contradictoire-mission-${req.mission.id}.pdf`;
    await sendPdfWithoutArchive(res, {
      filename,
      doc,
    });
  } catch (error) {
    console.error('Erreur rapport preliminaire contradictoire PDF', error);
    res.status(500).json({ message: 'Impossible de generer le rapport preliminaire contradictoire' });
  }
});

router.post('/:id/damage-notice-report', loadMissionForUser, async (req, res) => {
  try {
    const doc = createMissionDamageNoticeReport(req.mission, req.body || {});
    const filename = `avis-dommages-mission-${req.mission.id}.pdf`;
    await sendPdfWithoutArchive(res, {
      filename,
      doc,
    });
  } catch (error) {
    console.error('Erreur avis des dommages PDF', error);
    res.status(500).json({ message: "Impossible de generer l'avis des dommages" });
  }
});

router.get('/:id', loadMissionForUser, async (req, res) => {
  try {
    const [photos, documents, damagesData, laborData] = await Promise.all([
      listPhotosByMission(req.params.id),
      listDocumentsByMission(req.params.id),
      listDamagesByMission(req.params.id),
      listLaborsByMission(req.params.id),
    ]);
    res.json({
      mission: req.mission,
      photos,
      documents,
      damages: damagesData.items,
      damageTotals: damagesData.totals,
      labors: laborData.entries,
      laborTotals: laborData.totals,
      photoLabels: PHOTO_LABELS,
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur lors de la recuperation de la mission' });
  }
});

router.post('/', authorizeRoles(ROLES.GESTIONNAIRE), async (req, res) => {
  try {
    const mission = await missionService.createMission(req.body, req.user.id);
    res.status(201).json(mission);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.put('/:id', authorizeRoles(ROLES.GESTIONNAIRE), async (req, res) => {
  try {
    const existing = await missionService.getMissionById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Mission introuvable' });
    }

    const mission = await missionService.updateMission(req.params.id, req.body || {});
    res.json(mission);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.patch('/:id/status', loadMissionForUser, async (req, res) => {
  const { statut } = req.body;
  if (!statut) {
    return res.status(400).json({ message: 'Nouveau statut requis' });
  }

  if (!MISSION_STATUSES.includes(statut)) {
    return res.status(400).json({ message: 'Statut invalide' });
  }

  if (statut === 'terminee' && req.user.role !== ROLES.GESTIONNAIRE) {
    return res.status(403).json({ message: 'Seul le gestionnaire peut cloturer la mission' });
  }

  try {
    const updated = await missionService.updateMissionStatus(req.params.id, statut);
    res.json(updated);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.patch('/:id/reglement', loadMissionForUser, async (req, res) => {
  if (typeof req.body?.regle !== 'boolean') {
    return res.status(400).json({ message: 'Valeur de reglement invalide' });
  }

  try {
    const updated = await missionService.updateMissionRegle(req.params.id, req.body.regle);
    res.json(updated);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.delete('/:id', authorizeRoles(ROLES.GESTIONNAIRE), async (req, res) => {
  try {
    const existing = await missionService.getMissionById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Mission introuvable' });
    }

    await missionService.deleteMission(req.params.id);

    try {
      const missionDir = path.join(UPLOAD_DIR, req.params.id);
      if (fs.existsSync(missionDir)) {
        fs.rmSync(missionDir, { recursive: true, force: true });
      }
    } catch (err) {
      console.error('Suppression des fichiers mission impossible', err);
    }

    res.status(204).send();
  } catch (error) {
    res.status(500).json({ message: 'Erreur lors de la suppression de la mission' });
  }
});

router.post(
  '/:id/documents',
  loadMissionForUser,
  documentUpload.array('documents', 10),
  async (req, res) => {
    if (!req.files || !req.files.length) {
      return res.status(400).json({ message: 'Aucun fichier recu' });
    }

    const invalidFiles = req.files.filter((file) => !isAllowedDocumentFile(file));
    if (invalidFiles.length) {
      invalidFiles.forEach((file) => {
        try {
          fs.unlinkSync(file.path);
        } catch (error) {
          if (error.code !== 'ENOENT') {
            console.error('Impossible de supprimer un fichier document invalide', error);
          }
        }
      });
      return res.status(400).json({ message: 'Formats autorises : PDF, DOC, DOCX ou TXT.' });
    }

    try {
      const files = req.files.map((file) => ({
        ...file,
        relativePath: `${req.params.id}/${file.filename}`,
        originalName: file.originalname,
        mimeType: file.mimetype,
      }));

      await addDocuments({
        missionId: req.params.id,
        files,
        uploadedBy: req.user.id,
      });

      let mission = req.mission;
      if (
        req.user.role === ROLES.AGENT &&
        mission.statut !== 'terminee' &&
        mission.statut !== 'en_cours'
      ) {
        mission = await missionService.updateMissionStatus(req.params.id, 'en_cours');
      } else {
        mission = await missionService.getMissionById(req.params.id);
      }

      const documents = await listDocumentsByMission(req.params.id);
      res.status(201).json({ documents, mission });
    } catch (error) {
      console.error('Erreur document upload', error);
      res.status(500).json({ message: 'Erreur lors de lenregistrement des documents' });
    }
  }
);

router.delete('/:id/documents/:documentId', loadMissionForUser, async (req, res) => {
  try {
    const document = await getDocumentById(req.params.documentId);
    if (!document || document.missionId !== Number(req.params.id)) {
      return res.status(404).json({ message: 'Document introuvable' });
    }

    const absolutePath = path.join(UPLOAD_DIR, document.fichier);
    try {
      fs.unlinkSync(absolutePath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('Impossible de supprimer le fichier document', err);
      }
    }

    await deleteDocument(document.id);
    const [documents, mission] = await Promise.all([
      listDocumentsByMission(req.params.id),
      missionService.getMissionById(req.params.id),
    ]);
    res.json({ documents, mission });
  } catch (error) {
    res.status(500).json({ message: 'Erreur lors de la suppression du document' });
  }
});

router.post(
  '/:id/photos',
  loadMissionForUser,
  receiveMissionPhotos,
  async (req, res) => {
    if (!req.files || !req.files.length) {
      return res.status(400).json({ message: 'Aucun fichier recu' });
    }

    const phase = PHOTO_PHASES.includes(req.body.phase) ? req.body.phase : 'avant';
    let label;
    try {
      label = normalizePhotoLabel(req.body.label);
    } catch (error) {
      cleanupUploadedFiles(req.files);
      return res.status(400).json({ message: error.message });
    }

    let files = [];
    let photosPersisted = false;
    try {
      const uploadedAt = new Date().toISOString();
      for (const file of req.files) {
        const optimizedFile = await optimizeUploadedPhoto(file, { uploadedAt });
        files.push({
          ...optimizedFile,
          relativePath: `${req.params.id}/${optimizedFile.filename}`,
        });
      }

      await addPhotos({
        missionId: req.params.id,
        files,
        phase,
        label,
        uploadedBy: req.user.id,
        uploadedAt,
      });
      photosPersisted = true;

      let mission = req.mission;
      if (
        req.user.role === ROLES.AGENT &&
        mission.statut !== 'terminee' &&
        mission.statut !== 'en_cours'
      ) {
        mission = await missionService.updateMissionStatus(req.params.id, 'en_cours');
      } else {
        mission = await missionService.getMissionById(req.params.id);
      }

      const photos = await listPhotosByMission(req.params.id);
      res.status(201).json({ photos, mission });
    } catch (error) {
      if (!photosPersisted) {
        cleanupUploadedFiles([...req.files, ...files]);
      }
      console.error('Erreur photo upload', error);
      res.status(500).json({ message: 'Erreur lors de lenregistrement des photos' });
    }
  }
);

router.patch('/:id/photos/:photoId', loadMissionForUser, async (req, res) => {
  if (!canEditMission(req)) return res.status(403).json({ message: 'Acces refuse' });
  try {
    const photo = await getPhotoById(req.params.photoId);
    if (!photo || photo.missionId !== Number(req.params.id)) {
      return res.status(404).json({ message: 'Photo introuvable' });
    }
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'label')) {
      return res.status(400).json({ message: 'Champ libelle requis, une valeur vide est autorisee' });
    }
    let label;
    try {
      label = normalizePhotoLabel(req.body.label);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    const updated = await updatePhotoLabel(photo.id, photo.missionId, label);
    res.json({ ...updated, url: `/uploads/${updated.fichier}` });
  } catch (error) {
    res.status(500).json({ message: 'Modification du libelle impossible' });
  }
});

router.delete('/:id/photos/:photoId', loadMissionForUser, async (req, res) => {
  try {
    const photo = await getPhotoById(req.params.photoId);
    if (!photo || photo.missionId !== Number(req.params.id)) {
      return res.status(404).json({ message: 'Photo introuvable' });
    }

    const absolutePath = path.join(UPLOAD_DIR, photo.fichier);
    try {
      fs.unlinkSync(absolutePath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('Impossible de supprimer le fichier photo', err);
      }
    }

    await deletePhoto(photo.id);
    const photos = await listPhotosByMission(req.params.id);
    const mission = await missionService.getMissionById(req.params.id);
    res.json({ photos, mission });
  } catch (error) {
    res.status(500).json({ message: 'Erreur lors de la suppression de la photo' });
  }
});

router.get('/:id/damages', loadMissionForUser, async (req, res) => {
  try {
    const damages = await listDamagesByMission(req.params.id);
    res.json(damages);
  } catch (error) {
    res.status(500).json({ message: 'Impossible de recuperer les dommages' });
  }
});

router.post('/:id/damages', loadMissionForUser, async (req, res) => {
  if (!canEditMission(req)) {
    return res.status(403).json({ message: 'Acces refuse' });
  }
  const { piece, priceHt, vetuste, pieceType, withVat } = req.body || {};
  try {
    await addDamage({
      missionId: req.params.id,
      piece,
      priceHt,
      vetuste,
      pieceType,
      withVat,
    });
    const damages = await listDamagesByMission(req.params.id);
    res.status(201).json(damages);
  } catch (error) {
    res.status(400).json({ message: error.message || 'Enregistrement impossible' });
  }
});

router.put('/:id/damages/:damageId', loadMissionForUser, async (req, res) => {
  if (!canEditMission(req)) {
    return res.status(403).json({ message: 'Acces refuse' });
  }
  const { piece, priceHt, vetuste, pieceType, withVat } = req.body || {};
  try {
    const damage = await getDamageById(req.params.damageId);
    if (!damage || damage.missionId !== Number(req.params.id)) {
      return res.status(404).json({ message: 'Element introuvable' });
    }
    await updateDamage(damage.id, { piece, priceHt, vetuste, pieceType, withVat });
    const damages = await listDamagesByMission(req.params.id);
    res.json(damages);
  } catch (error) {
    res.status(400).json({ message: error.message || 'Mise a jour impossible' });
  }
});

router.delete('/:id/damages/:damageId', loadMissionForUser, async (req, res) => {
  if (!canEditMission(req)) {
    return res.status(403).json({ message: 'Acces refuse' });
  }
  try {
    const damage = await getDamageById(req.params.damageId);
    if (!damage || damage.missionId !== Number(req.params.id)) {
      return res.status(404).json({ message: 'Element introuvable' });
    }
    await deleteDamage(damage.id);
    const damages = await listDamagesByMission(req.params.id);
    res.json(damages);
  } catch (error) {
    res.status(500).json({ message: 'Suppression impossible' });
  }
});

router.get('/:id/labors', loadMissionForUser, async (req, res) => {
  try {
    const data = await listLaborsByMission(req.params.id);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: 'Impossible de recuperer les donnees main d’oeuvre' });
  }
});

router.put('/:id/labors', loadMissionForUser, async (req, res) => {
  if (!canEditMission(req)) {
    return res.status(403).json({ message: 'Acces refuse' });
  }
  const { entries, suppliesHt, suppliesTtc } = req.body || {};
  try {
    const data = await saveLabors(req.params.id, { entries, suppliesHt, suppliesTtc });
    res.json(data);
  } catch (error) {
    res.status(400).json({ message: error.message || 'Enregistrement impossible' });
  }
});

module.exports = router;
