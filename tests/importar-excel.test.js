const path = require('path');
const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const { IvaCompra, Local, Movimiento, Producto, Rubro, Subrubro, User } = require('../models');

// Los archivos están guardados en tests/archivos y no se arman acá: si los escribiera la misma
// librería que los lee, un cambio de versión podría esconder un error.
setupTestDb();

const token = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
const tokenLector = jwt.sign({ usuario: 'lector', role: 'viewer', userId: 2 }, process.env.JWT_SECRET);
const archivo = nombre => path.join(__dirname, 'archivos', nombre);

const RUTAS = ['/api/movimientos/import/1', '/api/iva/compras/import', '/api/stock/import-productos'];

const subir = (ruta, contenido, campos = {}) => {
  const req = request(app).post(ruta).set('Authorization', `Bearer ${token}`);
  for (const [k, v] of Object.entries(campos)) req.field(k, v);
  return Buffer.isBuffer(contenido) ? req.attach('file', contenido, 'grande.xlsx') : req.attach('file', archivo(contenido));
};

beforeEach(async () => {
  await User.create([
    { _id: 1, usuario: 'admin', role: 'admin', activo: true },
    { _id: 2, usuario: 'lector', role: 'viewer', activo: true },
  ]);
  await Local.create({ _id: 1, nombre: 'Local' });
  await Rubro.create({ _id: 1, nombre: 'Proveedores', local_id: 1 });
});

describe.each(['xlsx', 'xls'])('Movimientos: importar un .%s', ext => {
  const mapping = JSON.stringify({
    Fecha: 'fecha',
    Importe: 'monto',
    Pago: 'pago',
    Vencimiento: 'fecha_vencimiento',
    Factura: 'campo:Factura',
    Detalle: 'campo:Detalle',
  });

  it('guarda el día, los decimales y las celdas vacías', async () => {
    const res = await subir('/api/movimientos/import/1', `movimientos.${ext}`, { mapping });
    expect(res.status).toBe(200);
    expect(res.body.sheets).toEqual([
      { name: 'Mayorista Uno', created: 4, skipped: 1, duplicates: 0 },
      { name: 'Mayorista Dos', created: 3, skipped: 0, duplicates: 0 },
      { name: 'Vacia', created: 0, skipped: 0, duplicates: 0 },
    ]);

    const uno = await Subrubro.findOne({ nombre: 'Mayorista Uno' }).lean();
    const facturas = await Movimiento.find({ subrubro_id: uno._id }).sort({ _id: 1 }).lean();
    expect(facturas.map(m => [m.tipo, m.fecha, m.monto, m.fecha_vencimiento, m.campos_extra])).toEqual([
      ['factura', '2025-01-01', 1234.56, '2025-01-31', { Factura: 'A-0001', Detalle: 'Harina' }],
      ['factura', '2025-01-31', 0.1, null, { Factura: 'A-0002' }],
      ['factura', '2025-03-01', 1500000.75, '2025-12-31', { Factura: 'A-0003', Detalle: 'Azúcar' }],
      ['factura', '2025-03-01', 99, null, { Factura: 'A-0004', Detalle: 'Sin fecha' }],
    ]);

    const dos = await Subrubro.findOne({ nombre: 'Mayorista Dos' }).lean();
    const pagos = await Movimiento.find({ subrubro_id: dos._id }).sort({ _id: 1 }).lean();
    expect(pagos.map(m => [m.tipo, m.fecha, m.pago])).toEqual([
      ['pago', '2024-07-05', 2500.5],
      ['pago', '2024-07-05', 1234.56],
      ['pago', '2024-07-09', 300.25],
    ]);
  });
});

describe.each(['xlsx', 'xls'])('Compras de IVA: importar un .%s', ext => {
  it('guarda el día, los decimales y las celdas vacías', async () => {
    const res = await subir('/api/iva/compras/import', `compras.${ext}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ importadas: 3, duplicadas: 0, vacias: 1 });

    const compras = await IvaCompra.find().sort({ _id: 1 }).lean();
    expect(compras.map(c => [c.fecha, c.mes, c.tipo, c.nro_doc, c.razon_social, c.neto_gravado, c.total_iva, c.imp_total])).toEqual([
      ['2025-07-01', '2025-07', 'Factura A', '30000000017', 'Proveedor Uno', 1000.4, 210.08, 1210.48],
      ['2025-07-31', '2025-07', 'Nota de Crédito A', '', 'Proveedor Dos', 0, 0.21, -121.5],
      ['2025-12-31', '2025-12', 'Factura B', '30000000025', 'Proveedor Tres', 0, 0, 1234.56],
    ]);
  });
});

// La 0.18.5 leía mal estos dos casos. Si alguno falla, se volvió a una versión vieja de xlsx.
describe('Fechas que xlsx 0.18.5 leía mal', () => {
  const fechasMovimientos = async nombre => {
    const mapping = JSON.stringify({ Fecha: 'fecha', 'Imp. Total': 'monto' });
    expect((await subir('/api/movimientos/import/1', nombre, { mapping })).status).toBe(200);
    return (await Movimiento.find().sort({ _id: 1 }).lean()).map(m => m.fecha);
  };
  const fechasIva = async nombre => {
    expect((await subir('/api/iva/compras/import', nombre)).status).toBe(200);
    return (await IvaCompra.find().sort({ _id: 1 }).lean()).map(c => c.fecha);
  };

  // Excel viejo de Mac: cuenta los días desde 1904. Se guardaban 4 años y 1 día antes.
  it('un Excel con base 1904 guarda el día correcto', async () => {
    const dias = ['2025-07-01', '2025-07-31'];
    expect(await fechasMovimientos('base-1904.xlsx')).toEqual(dias);
    expect(await fechasIva('base-1904.xlsx')).toEqual(dias);
  });

  // Días en que Argentina adelantó la hora a medianoche. En UTC no fallaba; en hora argentina, IVA guardaba el día anterior.
  it.each(['xlsx', 'xls'])('los días de cambio de hora de un .%s guardan el día correcto', async ext => {
    const dias = ['2007-12-30', '2008-10-19'];
    expect(await fechasMovimientos(`cambio-de-hora.${ext}`)).toEqual(dias);
    expect(await fechasIva(`cambio-de-hora.${ext}`)).toEqual(dias);
  });
});

// Esta importación no convierte fechas: una fecha queda como el número de serie de Excel.
describe.each([
  ['xlsx', '45717'],
  ['xls', '45717'],
  ['csv', 'Surtidas'],
])('Stock: importar un .%s', (ext, ultimaDescripcion) => {
  it('guarda los decimales, las celdas vacías y el subrubro', async () => {
    await Subrubro.create({ _id: 1, nombre: 'Mayorista Uno', rubro_id: 1 });
    const res = await subir('/api/stock/import-productos', `productos.${ext}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ creados: 3, actualizados: 0 });

    const productos = await Producto.find().sort({ _id: 1 }).lean();
    expect(productos.map(p => [p.nombre, p.categoria, p.unidad, p.stock_actual, p.stock_minimo, p.precio_costo, p.precio_venta, p.subrubro_id])).toEqual([
      ['Harina 000', 'Almacén', 'kg', 12.5, 3, 850.75, 1200.1, null],
      ['Yerba', '', 'unidad', 0, 0, 0.1, 0, null],
      ['7790001', 'Galletitas', 'unidad', -2, 0, 99, 150.99, 1],
    ]);
    expect(productos.map(p => p.descripcion)).toEqual(['Bolsa de 1 kg', '', ultimaDescripcion]);
  });
});

describe('Importar Excel: sesión, permiso y tamaño', () => {
  it.each(RUTAS)('%s pide sesión de administrador', async ruta => {
    expect((await request(app).post(ruta)).status).toBe(401);
    expect((await request(app).post(ruta).set('Authorization', `Bearer ${tokenLector}`)).status).toBe(403);
  });

  it.each(RUTAS)('%s rechaza un archivo de más de 10 MB', async ruta => {
    const res = await subir(ruta, Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('El archivo es demasiado grande (máximo 10 MB)');
  });
});
