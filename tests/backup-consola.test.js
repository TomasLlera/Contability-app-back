const fs = require('fs');
const path = require('path');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const AdmZip = require('adm-zip');
const mongoose = require('mongoose');
const { setupTestDb } = require('./setup');
const { carpetaTemporal, correrScript } = require('./consola');
const app = require('../server');
const models = require('../models');
const { COLECCIONES_BACKUP } = require('../utils/coleccionesBackup');

setupTestDb();

const carpeta = carpetaTemporal();
const ARCHIVO = path.join(carpeta, 'backup.json');
const NOMBRES = COLECCIONES_BACKUP.map(c => c.model);
const F = '2025-03-01';

// Un documento inventado por colección, con el _id más alto igual a su contador.
const DATOS = {
  Local: { _id: 3, nombre: 'Almacén Ñandú', icon: '🏠' },
  Rubro: { _id: 4, nombre: 'Proveedores', local_id: 3 },
  Subrubro: { _id: 5, rubro_id: 4, nombre: 'Mayorista', monto_base: 0 },
  Movimiento: { _id: 6, subrubro_id: 5, tipo: 'factura', monto: 1234.56, fecha: F, campos_extra: { Factura: 'A-0001' } },
  ConceptoSumatoria: { _id: 2, subrubro_id: 5, nombre: 'Luz', nombre_normalizado: 'luz' },
  MovimientoSumatoria: { _id: 2, subrubro_id: 5, concepto_id: 2, fecha: F, monto: 10, origen: 'caja' },
  Banco: { _id: 2, nombre: 'Banco Uno', es_predeterminado: true },
  MovimientoBanco: { _id: 2, fecha: F, banco_origen_id: 1, banco_destino_id: 2, monto: 50 },
  Campo: { _id: 2, rubro_id: 4, nombre: 'Factura' },
  Categoria: { _id: 2, rubro_id: 4, nombre: 'Flete' },
  CajaMovimiento: { _id: 7, fecha: F, tipo: 'gasto', concepto: 'LIMPIEZA', monto: 500.5, metodo: 'efectivo' },
  CajaConfig: { _id: 'main', empleados: [{ nombre: 'Ana' }], proveedores: [{ nombre: 'Mayorista', subrubro_id: 5 }] },
  AppConfig: { _id: 'main', email_alertas: 'alertas@example.com' },
  ImportConfig: { rubro_id: 4, mapping: { fecha: 'Fecha' } },
  Producto: { _id: 2, nombre: 'Harina', stock_actual: 12.5 },
  MovimientoStock: { _id: 2, producto_id: 2, tipo: 'entrada', cantidad: 3 },
  IvaCompra: { _id: 2, proveedor: 'Mayorista', fecha: F },
  IvaVenta: { _id: 2, fecha: F },
  IvaConfig: { _id: 'main', mapping: { total: 'Total' } },
  IvaCredito: { _id: 2, fecha: F },
  IvaAjuste: { _id: '2025-03' },
  VentaSistema: { _id: 2, fecha: F },
  TarjetaTransaccion: { _id: 2, tipo: 'qr', fecha: F, monto: 20 },
  Recordatorio: { _id: 2, titulo: 'Pagar la luz' },
  User: { _id: 2, usuario: 'jefe', password_hash: bcrypt.hashSync('clave123', 4), role: 'superadmin' },
  Audit: { _id: 2, usuario: 'jefe', accion: 'create', recurso: 'local', diff: { a: 1 } },
};
const CONTADORES = {
  locales: 3,
  rubros: 4,
  subrubros: 5,
  movimientos: 6,
  sumatoria_conceptos: 2,
  sumatoria_movimientos: 2,
  bancos: 2,
  movimientos_banco: 2,
  campos_rubro: 2,
  categorias_movimiento: 2,
  caja: 7,
  productos: 2,
  movimientos_stock: 2,
  iva_compras: 2,
  iva_ventas: 2,
  iva_creditos: 2,
  ventas_sistema: 2,
  tarjetas: 2,
  recordatorios: 2,
  users: 2,
  audit: 2,
};

const cargarTodo = async () => {
  for (const [modelo, doc] of Object.entries(DATOS)) await models[modelo].create(doc);
  await models.Counter.create(Object.entries(CONTADORES).map(([_id, seq]) => ({ _id, seq })));
};
const vaciar = () => Promise.all(Object.values(mongoose.connection.collections).map(c => c.deleteMany({})));
const foto = async (nombres = NOMBRES) => {
  const r = {};
  for (const n of nombres) r[n] = JSON.parse(JSON.stringify(await models[n].find().sort({ _id: 1 }).lean()));
  return r;
};
const backup = () => correrScript('backup.js', [ARCHIVO], carpeta);
const restaurar = (...opciones) => correrScript('restore.js', [ARCHIVO, ...opciones], carpeta);
const entrar = (usuario, password) => request(app).post('/api/auth/login').send({ usuario, password });

// backup.json del ZIP que se baja desde Configuración.
async function backupWeb() {
  const { token } = (await entrar('jefe', 'clave123')).body;
  const res = await request(app)
    .get('/api/backup/export')
    .set('Authorization', `Bearer ${token}`)
    .buffer(true)
    .parse((r, cb) => {
      const partes = [];
      r.on('data', x => partes.push(x));
      r.on('end', () => cb(null, Buffer.concat(partes)));
    });
  return JSON.parse(new AdmZip(res.body).readAsText('backup.json'));
}

beforeEach(cargarTodo);

describe('backup de la consola y de la web', () => {
  it('guardan las mismas colecciones', async () => {
    expect((await backup()).codigo).toBe(0);
    const consola = JSON.parse(fs.readFileSync(ARCHIVO, 'utf8')).data;
    const web = (await backupWeb()).data;
    expect(Object.keys(consola).sort()).toEqual(Object.keys(web).sort());
    for (const n of NOMBRES) expect(consola[n].length).toBeGreaterThan(0);
  });

  // Un modelo nuevo tiene que entrar al backup, o sumarse acá a propósito.
  it('solo quedan afuera los descartes de Caja y los eventos de recordatorios', () => {
    expect(
      mongoose
        .modelNames()
        .filter(n => !NOMBRES.includes(n))
        .sort()
    ).toEqual(['CajaDescarte', 'RecordatorioEvento']);
  });

  it('el de la consola avisa que lleva las contraseñas encriptadas', async () => {
    expect((await backup()).stdout).toMatch(/contraseña encriptada/);
  });
});

describe('ida y vuelta de un backup de consola', () => {
  it('en una base vacía recupera todo igual, y los usuarios pueden entrar', async () => {
    const antes = await foto();
    await backup();
    await vaciar();
    expect((await restaurar('--drop')).codigo).toBe(0);
    expect(await foto()).toEqual(antes);
    expect((await entrar('jefe', 'clave123')).status).toBe(200);
  });

  it('con --drop vuelve a lo guardado, aunque después haya cambiado', async () => {
    const antes = await foto();
    await backup();
    await models.Local.updateOne({ _id: 3 }, { nombre: 'Otro' });
    await models.IvaCompra.deleteMany({});
    await models.Movimiento.create({ _id: 50, subrubro_id: 5, tipo: 'factura', monto: 1, fecha: F });
    expect((await restaurar('--drop')).codigo).toBe(0);
    expect(await foto()).toEqual(antes);
  });
});

describe('npm run restore no deja a nadie sin entrar', () => {
  const guardar = dump => fs.writeFileSync(ARCHIVO, JSON.stringify(dump));

  it.each([
    ['con --drop', ['--drop']],
    ['sin --drop', []],
  ])('%s, el backup de la web no toca los usuarios y lo avisa', async (_, opciones) => {
    guardar(await backupWeb());
    await models.Local.updateOne({ _id: 3 }, { nombre: 'Otro' });
    const usuarios = await foto(['User']);
    const r = await restaurar(...opciones);
    expect(r.codigo).toBe(0);
    expect(r.stderr).toMatch(/User: .*sin contraseña.*no se modificaron/);
    expect(await foto(['User'])).toEqual(usuarios);
    expect((await entrar('jefe', 'clave123')).status).toBe(200);
    if (opciones.length) expect((await models.Local.findById(3).lean()).nombre).toBe('Almacén Ñandú');
  });

  it('si a un solo usuario le falta la contraseña, no toca ninguno', async () => {
    guardar({
      data: {
        User: [
          { ...DATOS.User, usuario: 'cambiado' },
          { _id: 8, usuario: 'sinclave', role: 'admin' },
        ],
      },
    });
    const usuarios = await foto(['User']);
    expect((await restaurar('--drop')).stderr).toMatch(/no se modificaron/);
    expect(await foto(['User'])).toEqual(usuarios);
  });

  it('un backup con la lista de usuarios vacía tampoco los borra', async () => {
    guardar({ data: { User: [], Local: [] } });
    expect((await restaurar('--drop')).stderr).toMatch(/User: .*no se modificaron/);
    expect(await models.User.countDocuments()).toBe(1);
    expect(await models.Local.countDocuments()).toBe(0);
  });

  it('después de restaurar un backup viejo de la web se puede crear otro usuario', async () => {
    const viejo = await backupWeb();
    await models.User.create({ _id: 3, usuario: 'nueva', password_hash: 'x', role: 'viewer' });
    await models.Counter.updateOne({ _id: 'users' }, { seq: 3 });
    guardar(viejo);
    await restaurar('--drop');
    const { token } = (await entrar('jefe', 'clave123')).body;
    const res = await request(app).post('/api/users').set('Authorization', `Bearer ${token}`).send({ usuario: 'otra', password: 'clave123' });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(4);
  });
});
