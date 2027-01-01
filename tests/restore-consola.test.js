const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const mongoose = require('mongoose');
const { setupTestDb } = require('./setup');
const { Local, Subrubro, Movimiento } = require('../models');

setupTestDb();

const SCRIPT = path.join(__dirname, '..', 'scripts', 'restore.js');
let carpeta;

beforeAll(() => {
  carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'kontia-restore-'));
});
afterAll(() => fs.rmSync(carpeta, { recursive: true, force: true }));

// Corre el script como desde la consola, contra la base en memoria. Arranca en una carpeta sin .env
// y solo con estas variables: nunca puede leer las reales.
function restaurar(contenido, ...opciones) {
  const archivo = path.join(carpeta, 'backup.json');
  fs.writeFileSync(archivo, typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  const { host, port, name } = mongoose.connection;
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONGODB_URI: `mongodb://${host}:${port}/${name}` };
  return new Promise(resolve => {
    execFile(process.execPath, [SCRIPT, archivo, ...opciones], { cwd: carpeta, env }, (err, stdout, stderr) =>
      resolve({ codigo: err ? err.code : 0, stdout, stderr })
    );
  });
}

const foto = async () => JSON.stringify(await Promise.all([Local, Subrubro, Movimiento].map(M => M.find().sort({ _id: 1 }).lean())));

beforeEach(async () => {
  await Local.create({ _id: 1, nombre: 'Local', icon: '🏠' });
  await Subrubro.create({ _id: 1, rubro_id: 1, nombre: 'Proveedor A', monto_base: 0 });
  await Movimiento.create({ _id: 1, subrubro_id: 1, tipo: 'factura', monto: 100, fecha: '2025-03-01' });
});

const SUBRUBRO_NUEVO = { _id: 9, rubro_id: 1, nombre: 'Nuevo', monto_base: 0 };

describe('npm run restore', () => {
  // La colección dañada viene después de una sana, que tampoco se tiene que tocar.
  it.each([
    ['un objeto', { 1: { _id: 1 } }],
    ['un texto', 'dañado'],
    ['un texto vacío', ''],
    ['null', null],
  ])('--drop: si una colección viene como %s, no borra nada', async (_, valor) => {
    const antes = await foto();
    const r = await restaurar({ data: { Subrubro: [SUBRUBRO_NUEVO], Movimiento: valor } }, '--drop');
    expect(await foto()).toBe(antes);
    expect(r.codigo).toBe(1);
    expect(r.stderr).toMatch(/no se pueden leer los datos de Movimiento\. No se modificó ningún dato\./);
  });

  it('sin --drop, una colección dañada tampoco cambia nada', async () => {
    const antes = await foto();
    const r = await restaurar({ data: { Subrubro: [SUBRUBRO_NUEVO], Movimiento: { 1: {} } } });
    expect(await foto()).toBe(antes);
    expect(r.codigo).toBe(1);
  });

  it('"data": null se rechaza con un mensaje claro', async () => {
    const antes = await foto();
    const r = await restaurar({ data: null }, '--drop');
    expect(await foto()).toBe(antes);
    expect(r.codigo).toBe(1);
    expect(r.stderr).toMatch(/formato inválido/);
  });

  it('un backup sano con --drop reemplaza sus colecciones y saltea las desconocidas', async () => {
    const r = await restaurar({ data: { NoExiste: 'x', Subrubro: [SUBRUBRO_NUEVO], Movimiento: [] } }, '--drop');
    expect(r.codigo).toBe(0);
    expect(r.stderr).toMatch(/NoExiste: modelo no encontrado/);
    expect((await Subrubro.find().lean()).map(s => s._id)).toEqual([9]);
    expect(await Movimiento.countDocuments()).toBe(0);
    expect(await Local.countDocuments()).toBe(1);
  });

  it('un backup sano sin --drop agrega y conserva lo que había', async () => {
    const r = await restaurar({ data: { Subrubro: [SUBRUBRO_NUEVO] } });
    expect(r.codigo).toBe(0);
    expect((await Subrubro.find().sort({ _id: 1 }).lean()).map(s => s._id)).toEqual([1, 9]);
  });
});
