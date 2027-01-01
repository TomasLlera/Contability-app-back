#!/usr/bin/env node
// Restaura un backup generado por backup.js.
// Uso: node scripts/restore.js <archivo.json> [--drop]
// --drop borra cada colección antes de insertar (cuidado).
// Los usuarios solo se restauran si todos traen su contraseña: el backup de la web sale sin ellas.
require('dotenv').config();
const fs = require('fs');
const mongoose = require('mongoose');
const models = require('../models');
const recalcularContadores = require('../utils/contadores');
const validarBackup = require('../utils/validarBackup');

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('Uso: node scripts/restore.js <archivo.json> [--drop]');
    process.exit(1);
  }
  const drop = process.argv.includes('--drop');
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI no definida');
    process.exit(1);
  }

  const raw = fs.readFileSync(file, 'utf8');
  const dump = JSON.parse(raw);
  try {
    validarBackup(dump?.data, Object.fromEntries(mongoose.modelNames().map(n => [n, n])));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  await mongoose.connect(uri);

  for (const [name, docs] of Object.entries(dump.data)) {
    const Model = models[name];
    if (!Model) {
      console.warn(`  ${name}: modelo no encontrado, salteando`);
      continue;
    }
    // Reemplazarlos por usuarios sin contraseña, o por ninguno, dejaría a todos sin poder entrar.
    if (name === 'User' && (docs.length === 0 || docs.some(u => !u?.password_hash))) {
      console.warn(`  User: ${docs.length ? 'hay usuarios sin contraseña en el archivo' : 'el archivo no trae usuarios'}, no se modificaron los actuales`);
      continue;
    }
    if (drop) await Model.deleteMany({});
    if (docs.length === 0) {
      console.log(`  ${name}: 0 docs`);
      continue;
    }
    await Model.insertMany(docs, { ordered: false }).catch(err => {
      console.warn(`  ${name}: algunos docs fallaron (${err.writeErrors?.length || 1} errores) — continuando`);
    });
    console.log(`  ${name}: ${docs.length} docs ${drop ? 'reemplazados' : 'insertados'}`);
  }

  // Un contador del archivo puede quedar por debajo de los _id que no se tocaron (usuarios).
  await recalcularContadores(new Map((await models.Counter.find().lean()).map(c => [c._id, c.seq])));

  await mongoose.disconnect();
  console.log('\nRestore completo');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
