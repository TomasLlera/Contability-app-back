const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const app = require('../server');
const { Banco, CajaMovimiento, IvaCompra, Local, Movimiento, Producto, Rubro, Subrubro, User } = require('../models');

setupTestDb();

const token = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
const auth = req => req.set('Authorization', `Bearer ${token}`);
const FECHA = '2026-10-14';
const RONDAS = [1, 2, 3, 4, 5];

beforeEach(async () => {
  await User.create({ _id: 1, usuario: 'admin', role: 'admin', activo: true });
  await Local.create({ _id: 1, nombre: 'Local' });
  await Rubro.create({ _id: 1, nombre: 'Proveedores', local_id: 1 });
});
afterEach(() => jest.restoreAllMocks());

const excel = (hoja, filas) => {
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.json_to_sheet(filas), hoja);
  return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' });
};
const DIAS = ['2026-10-01', '2026-10-02', '2026-10-03'];
const subir = (ruta, archivo, campos = {}, destino = app) => {
  const req = auth(request(destino).post(ruta));
  for (const [k, v] of Object.entries(campos)) req.field(k, v);
  return req.attach('file', archivo, 'prueba.xlsx');
};
const movimientos = (mode, destino) => () =>
  subir(
    '/api/movimientos/import/1',
    excel(
      'Proveedor nuevo',
      DIAS.map((Fecha, i) => ({ Fecha, Monto: 100 + i }))
    ),
    { mapping: JSON.stringify({ Fecha: 'fecha', Monto: 'monto' }), mode },
    destino
  );
const compras = () =>
  subir(
    '/api/iva/compras/import',
    excel(
      'Compras',
      DIAS.map((Fecha, i) => ({ Fecha, 'Razon Social': 'Proveedor', 'Imp. Total': 100 + i }))
    )
  );
const stock = () =>
  subir(
    '/api/stock/import-productos',
    excel(
      'Productos',
      DIAS.map((_, i) => ({ Nombre: `Producto ${i}`, 'Stock Actual': 5 }))
    )
  );

// nombre, pedido, modelo que se llena y el método con el que guarda
const IMPORTACIONES = [
  ['movimientos', movimientos('skip_duplicates'), Movimiento, 'insertMany'],
  ['movimientos, modo reemplazar', movimientos('replace'), Movimiento, 'insertMany'],
  ['compras de IVA', compras, IvaCompra, 'insertMany'],
  ['stock', stock, Producto, 'create'],
];

// Deja la primera importación frenada justo al guardar, hasta llamar a `seguir`.
const frenar = (Modelo, metodo) => {
  const original = Modelo[metodo].bind(Modelo);
  let seguir, avisar;
  const llego = new Promise(r => (avisar = r));
  const permiso = new Promise(r => (seguir = r));
  jest.spyOn(Modelo, metodo).mockImplementationOnce(async (...args) => {
    avisar();
    await permiso;
    return original(...args);
  });
  return { llego, seguir };
};

describe.each(IMPORTACIONES)('importar %s', (_nombre, importar, Modelo, metodo) => {
  it('con una en curso, la segunda recibe un 409 y no duplica nada', async () => {
    const { llego, seguir } = frenar(Modelo, metodo);
    const primera = importar().then(r => r);
    await llego;
    const segunda = await importar();
    seguir();
    expect(segunda.status).toBe(409);
    expect(segunda.body).toEqual({ error: 'Ya hay una importación en curso' });
    expect((await primera).status).toBe(200);
    expect(await Modelo.countDocuments()).toBe(3);
    expect((await importar()).status).toBe(200);
    expect(await Modelo.countDocuments()).toBe(3);
  });

  it('dos a la vez no duplican', async () => {
    const respuestas = await Promise.all([importar(), importar()]);
    expect(respuestas.map(r => r.status)).toContain(200);
    expect(await Modelo.countDocuments()).toBe(3);
    if (Modelo === Movimiento) expect(await Subrubro.countDocuments()).toBe(1);
  });

  it('después de un error se puede volver a importar', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Modelo, metodo).mockRejectedValueOnce(new Error('falla inventada'));
    expect((await importar()).status).toBeGreaterThanOrEqual(400);
    expect((await importar()).status).toBe(200);
    expect(await Modelo.countDocuments()).toBe(3);
  });
});

it('si se corta la conexión, la importación en curso conserva su turno hasta terminar', async () => {
  const { llego, seguir } = frenar(Movimiento, 'insertMany');
  const importar = movimientos('skip_duplicates');
  // Servidor propio: al cortar el pedido, supertest no cierra el suyo y Jest no terminaría.
  const servidor = app.listen(0);
  const primera = movimientos('skip_duplicates', servidor)();
  primera.end(() => {});
  await llego;
  primera.abort();
  await new Promise(r => servidor.close(r));
  expect((await importar()).status).toBe(409);
  seguir();
  let ultima = await importar();
  for (let i = 0; i < 50 && ultima.status === 409; i++) ultima = await importar();
  expect(ultima.status).toBe(200);
  expect(await Movimiento.countDocuments()).toBe(3);
});

describe('bancos', () => {
  const crear = nombre => auth(request(app).post('/api/bancos')).send({ nombre });
  const predeterminados = () => Banco.countDocuments({ es_predeterminado: true });

  it.each(RONDAS)('dos altas del mismo nombre a la vez dejan uno solo (%d)', async () => {
    const respuestas = await Promise.all([crear('Banco Albor'), crear('banco albor')]);
    expect(respuestas.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await Banco.countDocuments()).toBe(1);
  });

  it.each(RONDAS)('dos bancos distintos a la vez se guardan bien, con un solo predeterminado (%d)', async () => {
    const respuestas = await Promise.all([crear('Banco Albor'), crear('Billetera Zafiro')]);
    expect(respuestas.map(r => r.status)).toEqual([200, 200]);
    const bancos = await Banco.find().sort({ orden: 1 }).lean();
    expect(bancos.map(b => b.nombre).sort()).toEqual(['Banco Albor', 'Billetera Zafiro']);
    expect(bancos.map(b => b.orden)).toEqual([0, 1]);
    expect(await predeterminados()).toBe(1);
  });

  it.each(RONDAS)('dos cambios de predeterminado a la vez dejan uno solo (%d)', async () => {
    for (const nombre of ['Uno', 'Dos', 'Tres']) await crear(nombre);
    const [, dos, tres] = await Banco.find().sort({ orden: 1 }).lean();
    const elegir = b => auth(request(app).put(`/api/bancos/${b._id}`)).send({ es_predeterminado: true });
    await Promise.all([elegir(dos), elegir(tres)]);
    expect(await predeterminados()).toBe(1);
  });

  it('un alta que falla no traba a la siguiente', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Banco, 'create').mockRejectedValueOnce(new Error('falla inventada'));
    const respuestas = await Promise.all([crear('Banco Albor'), crear('Billetera Zafiro')]);
    expect(respuestas.map(r => r.status).sort()).toEqual([200, 500]);
    expect(await Banco.countDocuments()).toBe(1);
  });
});

describe('saldo en cuenta', () => {
  const porBancos = saldos => auth(request(app).put('/api/caja/saldos-cuenta')).send({ fecha: FECHA, saldos });
  const porCaja = (monto, banco_id) =>
    auth(request(app).post('/api/caja')).send({ fecha: FECHA, tipo: 'saldo_cuenta', concepto: 'Saldo en cuenta', monto, metodo: 'transferencia', banco_id });
  const guardados = async () => (await CajaMovimiento.find({ tipo: 'saldo_cuenta' }).sort({ banco_id: 1 }).lean()).map(s => [s.banco_id, s.monto]);

  beforeEach(async () => {
    await Banco.create([
      { _id: 1, nombre: 'Banco Albor', es_predeterminado: true },
      { _id: 2, nombre: 'Billetera Zafiro' },
    ]);
  });

  it.each([
    ['desde los saldos por banco', () => porBancos([{ banco_id: 1, monto: 1000 }]), () => porBancos([{ banco_id: 1, monto: 1000 }])],
    ['desde la Caja', () => porCaja(1000, 1), () => porCaja(1000, 1)],
    ['desde la Caja, sin elegir banco', () => porCaja(1000), () => porCaja(1000)],
    ['uno desde cada lado', () => porBancos([{ banco_id: 1, monto: 1000 }]), () => porCaja(1000, 1)],
  ])('dos a la vez del mismo día y banco dejan uno solo: %s', async (_caso, a, b) => {
    for (let ronda = 0; ronda < 5; ronda++) {
      await CajaMovimiento.deleteMany({});
      const respuestas = await Promise.all([a(), b()]);
      expect(respuestas.map(r => r.status)).toEqual([200, 200]);
      expect(await guardados()).toEqual([[1, 1000]]);
    }
  });

  it('dos bancos distintos a la vez se guardan bien', async () => {
    await Promise.all([porBancos([{ banco_id: 1, monto: 1000 }]), porBancos([{ banco_id: 2, monto: 500 }])]);
    expect(await guardados()).toEqual([
      [1, 1000],
      [2, 500],
    ]);
    await CajaMovimiento.deleteMany({});
    await Promise.all([porCaja(1000, 1), porCaja(500, 2)]);
    expect(await guardados()).toEqual([
      [1, 1000],
      [2, 500],
    ]);
  });

  it('desde la Caja, un saldo que ya existe se actualiza', async () => {
    const { id } = (await porCaja(1000, 1)).body;
    const r = await porCaja(1300, 1);
    expect(r.body).toMatchObject({ id, monto: 1300 });
    expect(await guardados()).toEqual([[1, 1300]]);
  });

  it('uno que falla no traba al siguiente', async () => {
    const respuestas = await Promise.all([porBancos([{ banco_id: 99, monto: 1 }]), porCaja(500, 1)]);
    expect(respuestas.map(r => r.status)).toEqual([400, 200]);
    expect(await guardados()).toEqual([[1, 500]]);
  });
});
