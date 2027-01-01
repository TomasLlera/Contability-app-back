const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const app = require('../server');
const { Producto, User } = require('../models');

setupTestDb();

const token = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);

// productos: { nombre: stock }
const importar = productos => {
  const filas = Object.entries(productos).map(([Nombre, stock]) => ({ Nombre, 'Stock Actual': stock }));
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.json_to_sheet(filas), 'Productos');
  return request(app)
    .post('/api/stock/import-productos')
    .set('Authorization', `Bearer ${token}`)
    .attach('file', XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }), 'productos.xlsx');
};
const guardados = async () => Object.fromEntries((await Producto.find().sort({ _id: 1 }).lean()).map(p => [p.nombre, p.stock_actual]));

beforeEach(async () => {
  await User.create({ _id: 1, usuario: 'admin', role: 'admin', activo: true });
});

describe('Importar stock: el producto se busca por su nombre exacto', () => {
  it.each(['Galletitas (x3)', 'Aceite 1.5', 'Pack 2+1', 'Yerba *oferta*', 'Surtido?', 'Fideos [500g]'])(
    'importar dos veces "%s" deja un solo producto, actualizado',
    async nombre => {
      expect((await importar({ [nombre]: 5 })).body).toEqual({ creados: 1, actualizados: 0 });
      expect((await importar({ [nombre]: 8 })).body).toEqual({ creados: 0, actualizados: 1 });
      expect(await Producto.find().lean()).toMatchObject([{ nombre, stock_actual: 8 }]);
    }
  );

  it.each(['Caja (rota', 'Caja [rota', '*Oferta'])('"%s" no corta la importación', async nombre => {
    const res = await importar({ 'Agua 2L': 1, [nombre]: 2, Yerba: 3 });
    expect(res.status).toBe(200);
    expect(await guardados()).toEqual({ 'Agua 2L': 1, [nombre]: 2, Yerba: 3 });
  });

  it('"Aceite 1.5" no toca "Aceite 1x5"', async () => {
    await importar({ 'Aceite 1x5': 10 });
    expect((await importar({ 'Aceite 1.5': 4 })).body).toEqual({ creados: 1, actualizados: 0 });
    expect(await guardados()).toEqual({ 'Aceite 1x5': 10, 'Aceite 1.5': 4 });
  });

  it('no distingue mayúsculas', async () => {
    await importar({ 'Galletitas (x3)': 5 });
    expect((await importar({ 'GALLETITAS (X3)': 9 })).body).toEqual({ creados: 0, actualizados: 1 });
    expect(await guardados()).toEqual({ 'GALLETITAS (X3)': 9 });
  });
});
