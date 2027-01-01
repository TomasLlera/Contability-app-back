const express = require('express');
const router = express.Router();
const AdmZip = require('adm-zip');
const { asyncHandler } = require('../middleware/errorHandler');
const requireSuperAdmin = require('../middleware/requireSuperAdmin');
const { writeAudit } = require('../middleware/audit');
const subirArchivo = require('../middleware/subirArchivo');
const { COLECCIONES_BACKUP } = require('../utils/coleccionesBackup');
const recalcularContadores = require('../utils/contadores');
const validarBackup = require('../utils/validarBackup');
const models = require('../models');

// Tope de lo que puede ocupar un ZIP ya descomprimido, sumando todos sus archivos. El límite de
// subida no alcanza: un ZIP de pocos KB puede declarar varios GB y dejar al servidor sin memoria.
// El export guarda los datos dos veces (backup.json y un archivo por sector): entran ~50 MB de datos.
const MAX_BACKUP_DESCOMPRIMIDO_MB = 100;

const recibirArchivo = subirArchivo(50);

// Colecciones que la importación NO toca por seguridad:
// - User: el backup no incluye contraseñas; reimportarlo dejaría a todos sin poder entrar.
// - Audit: es un registro histórico; reinsertarlo duplicaría o falsearía la traza.
const NO_IMPORTAR = new Set(['User', 'Audit']);

const README = `CA-Gestión — Backup de datos
================================

Este archivo ZIP contiene una copia completa de la base de datos, con cada
módulo en su propio archivo JSON (locales, rubros, subrubros, movimientos,
caja, stock, IVA, configuración y auditoría).

- metadata.json  → información general (fecha, versión, cantidad de registros).
- backup.json    → volcado canónico usado para RE-IMPORTAR.
- *.json         → cada colección por separado (para inspección).

IMPORTANTE
- usuarios.json NO incluye contraseñas.
- Para restaurar: Configuración → Backup y Recuperación → Importar, y subí
  este mismo ZIP. La importación NO modifica usuarios ni auditoría.
- La importación en modo "reemplazar" borra los datos actuales de cada módulo
  antes de cargar los del backup. Hacé un backup nuevo antes de importar.
`;

// GET /api/backup/export — descarga un ZIP con todos los datos sectorizados.
router.get(
  '/export',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const data = {};
    const counts = {};
    for (const { model, file } of COLECCIONES_BACKUP) {
      const Model = models[model];
      if (!Model) continue;
      let docs = await Model.find().lean();
      if (model === 'User') docs = docs.map(({ password_hash, ...rest }) => rest);
      data[model] = docs;
      counts[file] = docs.length;
    }

    const metadata = {
      app: 'CA-Gestión',
      version: 1,
      exportedAt: new Date().toISOString(),
      generatedBy: req.user?.usuario || 'desconocido',
      counts,
    };

    const zip = new AdmZip();
    zip.addFile('metadata.json', Buffer.from(JSON.stringify(metadata, null, 2)));
    zip.addFile('README.txt', Buffer.from(README));
    // Volcado canónico para reimportar
    zip.addFile('backup.json', Buffer.from(JSON.stringify({ version: 1, exportedAt: metadata.exportedAt, data }, null, 2)));
    for (const { model, file } of COLECCIONES_BACKUP) {
      zip.addFile(`${file}.json`, Buffer.from(JSON.stringify(data[model] ?? [], null, 2)));
    }
    const buf = zip.toBuffer();

    await writeAudit({
      usuario: req.user?.usuario || 'desconocido',
      user_id: req.user?.userId || null,
      accion: 'create',
      recurso: 'backup_export',
      recurso_id: metadata.exportedAt,
      diff: { counts },
      ip: req.ip,
    });

    const fecha = new Date().toISOString().slice(0, 10).replace(/-/g, '_');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="backup_${fecha}.zip"`);
    res.send(buf);
  })
);

// Lee backup.json del ZIP subido. adm-zip informa en inglés y sin código de error: acá se traduce.
function leerBackupDelZip(buffer) {
  let entry, texto;
  try {
    entry = new AdmZip(buffer, { maxSize: MAX_BACKUP_DESCOMPRIMIDO_MB * 1024 * 1024 }).getEntry('backup.json');
    if (entry) texto = entry.getData().toString('utf8');
  } catch (err) {
    if (/larger than the allowed/.test(err.message)) {
      throw new Error(`El backup es demasiado grande: descomprimido supera los ${MAX_BACKUP_DESCOMPRIMIDO_MB} MB permitidos. No se modificó ningún dato.`, {
        cause: err,
      });
    }
    throw new Error('El ZIP está dañado o no es un ZIP válido. No se modificó ningún dato.', { cause: err });
  }
  if (!entry) throw new Error('El ZIP no contiene backup.json (¿es un backup válido de CA-Gestión?)');
  try {
    return JSON.parse(texto);
  } catch (err) {
    throw new Error('El backup.json del ZIP está dañado. No se modificó ningún dato.', { cause: err });
  }
}

// Extrae el objeto `data` (Model → docs) de un archivo subido (ZIP o JSON).
function parseBackup(file) {
  const nombre = (file.originalname || '').toLowerCase();
  const esZip = nombre.endsWith('.zip') || file.mimetype === 'application/zip' || file.mimetype === 'application/x-zip-compressed';

  if (esZip) {
    const dump = leerBackupDelZip(file.buffer);
    if (!dump?.data || typeof dump.data !== 'object') throw new Error('backup.json con formato inválido');
    return dump.data;
  }

  // JSON suelto: acepta { data:{...} } o directamente { Model:[...] }
  const raw = JSON.parse(file.buffer.toString('utf8'));
  if (raw && typeof raw.data === 'object') return raw.data;
  if (raw && typeof raw === 'object') return raw;
  throw new Error('Archivo JSON con formato inválido');
}

// POST /api/backup/import  (multipart: file; body: mode=merge|replace)
router.post(
  '/import',
  requireSuperAdmin,
  recibirArchivo,
  asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Subí un archivo de backup (.zip o .json)' });

    let data, presentes;
    try {
      data = parseBackup(req.file);
      presentes = validarBackup(data, Object.fromEntries(COLECCIONES_BACKUP.map(s => [s.model, s.file])));
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const mode = req.body.mode === 'replace' ? 'replace' : 'merge';
    const resultado = {};
    const saltados = [];
    // Valores actuales de los contadores, antes de que el import los pise.
    const seqAntes = new Map((await models.Counter.find({}).lean()).map(c => [c._id, c.seq]));

    for (const model of presentes) {
      if (NO_IMPORTAR.has(model)) {
        saltados.push(model);
        continue;
      }
      // Los contadores no se copian del backup: se recalculan al final.
      if (model === 'Counter') {
        saltados.push(model);
        continue;
      }
      const Model = models[model];
      const docs = data[model];
      try {
        if (mode === 'replace') await Model.deleteMany({});
        if (docs.length > 0) {
          if (mode === 'replace') {
            await Model.insertMany(docs, { ordered: false });
          } else {
            // merge: upsert por _id
            const ops = docs.filter(d => d && d._id !== undefined).map(d => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } }));
            if (ops.length) await Model.bulkWrite(ops, { ordered: false });
          }
        }
        resultado[model] = docs.length;
      } catch (err) {
        // insertMany/bulkWrite pueden tener errores parciales (duplicados): no abortamos.
        resultado[model] = `${docs.length} (con avisos: ${err.writeErrors?.length || 1})`;
      }
    }

    await recalcularContadores(seqAntes);

    await writeAudit({
      usuario: req.user?.usuario || 'desconocido',
      user_id: req.user?.userId || null,
      accion: 'update',
      recurso: 'backup_import',
      recurso_id: new Date().toISOString(),
      diff: { mode, resultado, saltados },
      ip: req.ip,
    });

    res.json({ ok: true, mode, importado: resultado, saltados });
  })
);

module.exports = router;
