#!/usr/bin/env node
// Exporta a un único archivo JSON las mismas colecciones que el backup de la web.
// Uso: node scripts/backup.js [archivo_salida]
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { COLECCIONES_BACKUP } = require('../utils/coleccionesBackup');

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI no definida');
    process.exit(1);
  }

  await mongoose.connect(uri);
  const models = require('../models');

  const out = { version: 1, exportedAt: new Date().toISOString(), data: {} };
  for (const { model: name } of COLECCIONES_BACKUP) {
    out.data[name] = await models[name].find().lean();
    console.log(`  ${name}: ${out.data[name].length} docs`);
  }

  const fname = process.argv[2] || path.join('backups', `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(fname), { recursive: true });
  fs.writeFileSync(fname, JSON.stringify(out, null, 2));
  console.log(`\nBackup escrito en ${fname}`);
  console.log('Incluye los usuarios con su contraseña encriptada: no lo compartas ni lo subas a internet.');
  await mongoose.disconnect();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
