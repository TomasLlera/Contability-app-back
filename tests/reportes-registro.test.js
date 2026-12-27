const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');
const app = require('../server');
const { User, Counter, VentaSistema, TarjetaTransaccion } = require('../models');

setupTestDb();

let viewerToken;

const binario = (r, cb) => {
  const c = [];
  r.on('data', x => c.push(x));
  r.on('end', () => cb(null, Buffer.concat(c)));
};

async function bootstrap() {
  const id = await Counter.next('users');
  await User.create({ _id: id, usuario: 'mirada', password_hash: 'x', role: 'viewer', activo: true });
  viewerToken = jwt.sign({ usuario: 'mirada', role: 'viewer', userId: id }, process.env.JWT_SECRET);
}

async function descargar(ruta, query) {
  const res = await request(app).get(ruta).query(query).set('Authorization', `Bearer ${viewerToken}`).buffer(true).parse(binario);
  const wb = new ExcelJS.Workbook();
  if (res.status === 200) await wb.xlsx.load(res.body);
  return { res, wb };
}

// Busca la fila de datos cuya primera celda es `etiqueta` y devuelve sus valores (índice 1 =
// columna A). Se saltean las celdas combinadas: el subtítulo del reporte repite el nombre del mes.
function fila(ws, etiqueta) {
  let encontrada = null;
  ws.eachRow(row => {
    if (!encontrada && row.getCell(1).value === etiqueta && !row.getCell(1).isMerged) encontrada = row.values;
  });
  return encontrada;
}

async function venta(fecha, monto, tipo) {
  const _id = await Counter.next('ventas_sistema');
  await VentaSistema.collection.insertOne({ _id, fecha, mes: fecha.slice(0, 7), monto, ...(tipo ? { tipo } : {}), concepto: `venta ${fecha}` });
}

async function tarjeta(fecha, tipo, monto, empleado = '') {
  const _id = await Counter.next('tarjetas');
  await TarjetaTransaccion.create({ _id, fecha, mes: fecha.slice(0, 7), tipo, monto, empleado });
}

describe('Reporte de ventas por sistema', () => {
  beforeEach(async () => {
    await bootstrap();
    await venta('2026-06-15', 1000, 'ticket');
    await venta('2026-07-01', 2000, 'ticket');
    await venta('2026-07-01', 1000, 'facturado');
    await venta('2026-07-02', 500); // cargada antes de que existiera el tipo
    await venta('2026-08-05', 3000, 'facturado');
  });

  it('un viewer lo descarga como Excel con el nombre del rango', async () => {
    const { res, wb } = await descargar('/api/reportes/ventas-sistema', { desde: '2026-07', hasta: '2026-08' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toBe('attachment; filename="ventas_sistema_2026-07_a_2026-08.xlsx"');
    expect(wb.worksheets.map(w => w.name)).toEqual(['Resumen mensual', 'Detalle']);
  });

  it('el IVA 21% sale solo de lo facturado y las ventas sin tipo cuentan como ticket', async () => {
    const { wb } = await descargar('/api/reportes/ventas-sistema', { desde: '2026-07', hasta: '2026-08' });
    const ws = wb.getWorksheet('Resumen mensual');
    // [_, Mes, Ticket, Facturado, IVA, Total, Cantidad, Promedio diario, Dif, %]
    const julio = fila(ws, 'Julio 2026') || fila(ws, 'julio 2026');
    expect(julio).toBeTruthy();
    expect(julio.slice(2, 9)).toEqual([2500, 1000, 210, 3500, 3, 1750, 2500]);
    expect(julio[9]).toBeCloseTo(2.5);

    const total = fila(ws, 'TOTAL');
    expect(total.slice(2, 6)).toEqual([2500, 4000, 840, 6500]);
  });

  it('el detalle excluye el mes previo que solo se usa para comparar', async () => {
    const { wb } = await descargar('/api/reportes/ventas-sistema', { desde: '2026-07', hasta: '2026-07' });
    const ws = wb.getWorksheet('Detalle');
    const tipos = [];
    ws.eachRow(row => {
      if (['Ticket', 'Facturado'].includes(row.getCell(1).value)) tipos.push([row.getCell(1).value, row.getCell(2).value, row.getCell(5).value]);
    });
    expect(tipos).toEqual([
      ['Ticket', '2026-07-01', 2000],
      ['Facturado', '2026-07-01', 1000],
      ['Ticket', '2026-07-02', 500],
    ]);
  });

  it('un mes sin ventas, sin fila TOTAL y con el aviso', async () => {
    const { res, wb } = await descargar('/api/reportes/ventas-sistema', { desde: '2026-01' });
    expect(res.headers['content-disposition']).toBe('attachment; filename="ventas_sistema_2026-01.xlsx"');
    const ws = wb.getWorksheet('Resumen mensual');
    expect(fila(ws, 'TOTAL')).toBeNull();
    expect(fila(ws, 'Sin ventas en el período')).toBeNull(); // con un mes, hay fila del mes en 0
    expect(fila(wb.getWorksheet('Detalle'), 'Sin ventas en el período')).toBeTruthy();
  });

  it('si desde y hasta vienen al revés, los invierte', async () => {
    const { res } = await descargar('/api/reportes/ventas-sistema', { desde: '2026-08', hasta: '2026-07' });
    expect(res.headers['content-disposition']).toBe('attachment; filename="ventas_sistema_2026-07_a_2026-08.xlsx"');
  });

  it('sin token → 401', async () => {
    expect((await request(app).get('/api/reportes/ventas-sistema')).status).toBe(401);
  });
});

describe('Reporte de tarjetas', () => {
  beforeEach(async () => {
    await bootstrap();
    await tarjeta('2026-06-20', 'qr', 100, 'Ana');
    await tarjeta('2026-07-03', 'qr', 300, 'Ana');
    await tarjeta('2026-07-04', 'debito', 200, 'Beto');
    await tarjeta('2026-07-05', 'mercado_pago', 500, '  ');
    await tarjeta('2026-07-06', 'credito', 1000, 'Ana');
  });

  it('genera las 3 hojas', async () => {
    const { res, wb } = await descargar('/api/reportes/tarjetas', { desde: '2026-07' });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="tarjetas_2026-07.xlsx"');
    expect(wb.worksheets.map(w => w.name)).toEqual(['Resumen por tipo', 'Por empleado', 'Detalle']);
  });

  it('suma por tipo y compara contra el mes anterior', async () => {
    const { wb } = await descargar('/api/reportes/tarjetas', { desde: '2026-07' });
    const ws = wb.getWorksheet('Resumen por tipo');
    const julio = fila(ws, 'Julio 2026') || fila(ws, 'julio 2026');
    // [_, Mes, QR, Débito, Crédito, Prepaga, MP, Total, Dif, %]
    expect(julio.slice(2, 10)).toEqual([300, 200, 1000, 0, 500, 2000, 1900, 19]);
  });

  it('acumula por empleado, de mayor a menor, y sin nombre va a "Sin asignar"', async () => {
    const { wb } = await descargar('/api/reportes/tarjetas', { desde: '2026-07' });
    const ws = wb.getWorksheet('Por empleado');
    const filas = [];
    ws.eachRow(row => {
      if (['Ana', 'Beto', 'Sin asignar'].includes(row.getCell(1).value)) filas.push([row.getCell(1).value, row.getCell(7).value]);
    });
    expect(filas).toEqual([
      ['Ana', 1300],
      ['Sin asignar', 500],
      ['Beto', 200],
    ]);
  });
});
