const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const mongoose = require('mongoose');

// Carpeta temporal para los archivos de un test, sin .env. Se borra al terminar.
function carpetaTemporal() {
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'kontia-consola-'));
  afterAll(() => fs.rmSync(carpeta, { recursive: true, force: true }));
  return carpeta;
}

// Corre un script como desde la consola, contra la base en memoria. Arranca en una carpeta sin .env
// y solo con estas variables: nunca puede leer las reales.
function correrScript(script, args, carpeta) {
  const { host, port, name } = mongoose.connection;
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGODB_URI: `mongodb://${host}:${port}/${name}` };
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', script), ...args], { cwd: carpeta, env }, (err, stdout, stderr) =>
      resolve({ codigo: err ? err.code : 0, stdout, stderr })
    );
  });
}

module.exports = { carpetaTemporal, correrScript };
