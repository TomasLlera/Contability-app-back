const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const app = require('../server');
const { Audit, Banco, CajaMovimiento, Local, Movimiento, MovimientoBanco, Rubro, Subrubro, User } = require('../models');

// Express lee los parámetros de la URL con `qs`. Las URL van escritas a mano para
// controlar cómo viajan los espacios, los acentos y los símbolos.
setupTestDb();

const token = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
const get = url => request(app).get(url).set('Authorization', `Bearer ${token}`);

const FECHAS = ['2025-02-28', '2025-03-01', '2025-03-31', '2025-04-01'];
const RANGOS = [
  ['desde=2025-03-01&hasta=2025-03-31', ['2025-03-01', '2025-03-31']],
  ['desde=2025-03-31', ['2025-03-31', '2025-04-01']],
  ['hasta=2025-03-01', ['2025-02-28', '2025-03-01']],
  ['desde=&hasta=', FECHAS],
  ['', FECHAS],
];

beforeEach(async () => {
  await User.create({ _id: 1, usuario: 'admin', role: 'admin', activo: true });
  await Local.create({ _id: 1, nombre: 'Local' });
  await Rubro.create({ _id: 1, nombre: 'Proveedores', local_id: 1 });
  await Subrubro.create([
    { _id: 1, rubro_id: 1, nombre: 'Mayorista Ñandú', monto_base: 0 },
    { _id: 2, rubro_id: 1, nombre: 'Pérez & Hijos', monto_base: 0 },
  ]);
});

describe('Filtros por fecha: incluyen los dos extremos', () => {
  const fechas = lista => lista.map(x => x.fecha).sort();

  it.each(RANGOS)('movimientos de un subrubro: "%s"', async (filtro, esperadas) => {
    await Movimiento.create(FECHAS.map((fecha, i) => ({ _id: i + 1, subrubro_id: 1, tipo: 'factura', monto: 10, fecha })));
    const res = await get(`/api/movimientos/1?${filtro}`);
    expect(res.status).toBe(200);
    expect(fechas(res.body.movimientos)).toEqual(esperadas);
  });

  it.each(RANGOS)('Excel de movimientos: "%s"', async (filtro, esperadas) => {
    await Movimiento.create(FECHAS.map((fecha, i) => ({ _id: i + 1, subrubro_id: 1, tipo: 'factura', monto: 10, fecha })));
    const res = await get(`/api/movimientos/export/1?${filtro}`).responseType('blob');
    expect(res.status).toBe(200);
    const wb = XLSX.read(res.body, { type: 'buffer' });
    const filas = wb.SheetNames.flatMap(n => XLSX.utils.sheet_to_json(wb.Sheets[n]));
    expect(filas.map(f => f.Fecha).sort()).toEqual(esperadas);
  });

  it.each(RANGOS)('Caja por rango: "%s"', async (filtro, esperadas) => {
    await CajaMovimiento.create(FECHAS.map((fecha, i) => ({ _id: i + 1, fecha, tipo: 'gasto', concepto: 'x', monto: 10, metodo: 'efectivo' })));
    const res = await get(`/api/caja/rango?${filtro}`);
    expect(res.status).toBe(200);
    expect(fechas(res.body)).toEqual(esperadas);
  });

  it.each(RANGOS)('movimientos entre bancos: "%s"', async (filtro, esperadas) => {
    await Banco.create({ _id: 1, nombre: 'Banco' });
    await MovimientoBanco.collection.insertMany(FECHAS.map((fecha, i) => ({ _id: i + 1, fecha, monto: 10 })));
    const res = await get(`/api/bancos/movimientos?${filtro}`);
    expect(res.status).toBe(200);
    expect(fechas(res.body)).toEqual(esperadas);
  });

  it('auditoría: combina fechas, usuario, recurso y paginado', async () => {
    await Audit.collection.insertMany(
      FECHAS.flatMap((fecha, i) =>
        ['María José', 'admin'].map((usuario, j) => ({ _id: i * 2 + j + 1, fecha: `${fecha}T12:00:00.000Z`, usuario, accion: 'create', recurso: 'movimiento' }))
      )
    );
    const url = '/api/audit?recurso=movimiento&usuario=Mar%C3%ADa+Jos%C3%A9&desde=2025-03-01&hasta=2025-04-01&limit=1';
    const res = await get(`${url}&page=2`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, page: 2, limit: 1 });
    expect(res.body.items.map(i => i.fecha.slice(0, 10))).toEqual(['2025-03-01']);
  });
});

describe('Búsqueda de movimientos', () => {
  beforeEach(async () => {
    await Movimiento.create([
      { _id: 1, subrubro_id: 1, tipo: 'factura', monto: 10, fecha: '2025-03-01', concepto: 'Azúcar 50% + flete' },
      { _id: 2, subrubro_id: 2, tipo: 'factura', monto: 20, fecha: '2025-03-02', concepto: 'Harina [a,b]' },
      { _id: 3, subrubro_id: 2, tipo: 'factura', monto: 30, fecha: '2025-03-03', campos_extra: { factura: 'A-0001=X' } },
    ]);
  });

  const buscar = async qs => {
    const res = await get(`/api/movimientos/search?${qs}`);
    expect(res.status).toBe(200);
    return res.body.map(m => m.id);
  };

  it.each([
    ['acentos', 'q=az%C3%BAcar', [1]],
    ['espacio como %20', 'q=mayorista%20%C3%B1and', [1]],
    ['espacio como +', 'q=mayorista+%C3%B1and', [1]],
    ['& en el nombre del subrubro', 'q=P%C3%A9rez%20%26%20Hijos', [3, 2]],
    ['% y +', 'q=50%25%20%2B%20flete', [1]],
    ['corchetes y coma', 'q=%5Ba%2Cb%5D', [2]],
    ['corchetes sin codificar', 'q=[a,b]', [2]],
    ['número de factura con =', 'q=A-0001%3DX', [3]],
    ['sin resultados', 'q=inexistente', []],
    ['una sola letra', 'q=a', []],
    ['sin texto', '', []],
  ])('%s', async (_, qs, ids) => {
    expect(await buscar(qs)).toEqual(ids);
  });

  it('respeta el límite, del más nuevo al más viejo', async () => {
    expect(await buscar('q=rez&limit=1')).toEqual([3]);
  });
});
