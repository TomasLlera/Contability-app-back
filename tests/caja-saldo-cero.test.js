const { setupTestDb } = require('./setup');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const app = require('../server');
const { User, CajaMovimiento } = require('../models');
const { hoyLocal, sumarDias } = require('../utils/tz');

setupTestDb();

const HOY = hoyLocal();
const AYER = sumarDias(HOY, -1);
let token;
const auth = req => req.set('Authorization', `Bearer ${token}`);
const METODO = { saldo_cuenta: 'transferencia' };
const alta = (tipo, monto, fecha = HOY) =>
  auth(request(app).post('/api/caja')).send({
    fecha,
    tipo,
    concepto: 'Prueba',
    monto,
    metodo: METODO[tipo] || 'efectivo',
    confirmado: tipo === 'gasto' ? true : undefined,
  });
const editar = (id, cambios) => auth(request(app).put(`/api/caja/${id}`)).send(cambios);
const montoDe = async id => (await CajaMovimiento.findById(id).lean()).monto;

beforeEach(async () => {
  await User.create({ _id: 1, usuario: 'admin', password_hash: await bcrypt.hash('x', 4), role: 'admin', activo: true });
  token = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
});

describe('saldo inicial en 0', () => {
  it('se puede dar de alta', async () => {
    const r = await alta('saldo_inicial', 0);
    expect(r.status).toBe(200);
    expect(await montoDe(r.body.id)).toBe(0);
  });

  it('se puede editar a 0', async () => {
    const { id } = (await alta('saldo_inicial', 1200)).body;
    expect((await editar(id, { monto: 0, concepto: 'Saldo anterior', metodo: 'efectivo' })).status).toBe(200);
    expect(await montoDe(id)).toBe(0);
  });

  it('el día siguiente calcula el saldo partiendo de 0, no del saldo anterior', async () => {
    await alta('saldo_inicial', 5000, sumarDias(HOY, -2));
    await alta('saldo_inicial', 0, AYER);
    const saldoDeHoy = async () => (await auth(request(app).get('/api/caja/dia').query({ fecha: HOY }))).body.saldo_anterior;
    expect(await saldoDeHoy()).toEqual({ saldo: 0, ancla_fecha: AYER, ancla_monto: 0 });
    await alta('ingreso_extra', 300, AYER);
    await alta('gasto', 100, AYER);
    expect((await saldoDeHoy()).saldo).toBe(200);
  });

  it('un negativo se rechaza en el alta y en la edición', async () => {
    expect((await alta('saldo_inicial', -1)).status).toBe(400);
    const { id } = (await alta('saldo_inicial', 1200)).body;
    const r = await editar(id, { monto: -1 });
    expect([r.status, r.body.error]).toEqual([400, 'El saldo inicial no puede ser negativo']);
    expect(await montoDe(id)).toBe(1200);
  });
});

describe('saldo en cuenta', () => {
  it.each([0, -350.5])('acepta %d en el alta y en la edición', async monto => {
    const r = await alta('saldo_cuenta', monto);
    expect(r.status).toBe(200);
    expect(await montoDe(r.body.id)).toBe(monto);
    await editar(r.body.id, { monto: 10 });
    expect((await editar(r.body.id, { monto })).status).toBe(200);
    expect(await montoDe(r.body.id)).toBe(monto);
  });
});

describe('gastos, ingresos y empleados exigen más de 0', () => {
  it.each(['gasto', 'ingreso_extra', 'empleado'])('%s', async tipo => {
    for (const monto of [0, -5]) {
      const r = await alta(tipo, monto);
      expect([r.status, r.body.error]).toEqual([400, 'El monto debe ser mayor a 0']);
    }
    const { id } = (await alta(tipo, 50)).body;
    for (const monto of [0, -5]) expect((await editar(id, { monto })).status).toBe(400);
    expect(await montoDe(id)).toBe(50);
  });

  it('un saldo en 0 no se puede convertir en gasto', async () => {
    const { id } = (await alta('saldo_inicial', 0)).body;
    expect((await editar(id, { tipo: 'gasto' })).status).toBe(400);
  });
});

describe('un monto que falta nunca se guarda como 0', () => {
  const TIPOS = ['saldo_inicial', 'saldo_cuenta', 'gasto'];

  it.each(TIPOS)('alta de %s: vacío, espacios, nulo, ausente o que no es número', async tipo => {
    for (const monto of ['', '  ', null, undefined, 'abc', false, []]) expect((await alta(tipo, monto)).status).toBe(400);
    expect(await CajaMovimiento.countDocuments()).toBe(0);
  });

  it.each(TIPOS)('edición de %s: vacío, espacios, nulo o que no es número; sin monto no lo cambia', async tipo => {
    const { id } = (await alta(tipo, 80)).body;
    for (const monto of ['', '  ', null, 'abc', false, []]) expect((await editar(id, { monto })).status).toBe(400);
    expect((await editar(id, { concepto: 'Otro' })).status).toBe(200);
    expect(await montoDe(id)).toBe(80);
  });
});
