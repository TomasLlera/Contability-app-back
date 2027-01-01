const fs = require('fs');
const path = require('path');
const { setupTestDb } = require('./setup');
const { carpetaTemporal, correrScript } = require('./consola');
const { Local, Subrubro, Movimiento } = require('../models');

setupTestDb();

const carpeta = carpetaTemporal();

function restaurar(contenido, ...opciones) {
  const archivo = path.join(carpeta, 'backup.json');
  fs.writeFileSync(archivo, typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  return correrScript('restore.js', [archivo, ...opciones], carpeta);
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
