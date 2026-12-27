const { setupTestDb } = require('./setup');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../server');
const { User, Counter, Local, Rubro, Subrubro, Movimiento } = require('../models');

setupTestDb();

let adminToken, subrubroId;

async function bootstrap() {
  const ah = await bcrypt.hash('admin123', 4);
  const aid = await Counter.next('users');
  await User.create({ _id: aid, usuario: 'admin', password_hash: ah, role: 'admin', activo: true });
  adminToken = (await request(app).post('/api/auth/login').send({ usuario: 'admin', password: 'admin123' })).body.token;

  const lid = await Counter.next('locales');
  await Local.create({ _id: lid, nombre: 'Local Test', icon: '🏠' });
  const rid = await Counter.next('rubros');
  await Rubro.create({ _id: rid, nombre: 'Rubro Test', local_id: lid });
  const sid = await Counter.next('subrubros');
  await Subrubro.create({ _id: sid, rubro_id: rid, nombre: 'Sub Test', monto_base: 0, dia_vencimiento: 10 });
  subrubroId = sid;
}

const cambiarRegla = body => request(app).put(`/api/subrubros/${subrubroId}`).set('Authorization', `Bearer ${adminToken}`).send(body);

describe('Recalcular vencimientos al cambiar la regla del subrubro', () => {
  beforeEach(bootstrap);

  // Sin fecha de emisión no hay desde dónde recalcular: el vencimiento cargado a mano se conserva.
  it('una factura impaga con fecha null conserva su fecha_vencimiento', async () => {
    const id = await Counter.next('movimientos');
    await Movimiento.create({
      _id: id,
      subrubro_id: subrubroId,
      tipo: 'factura',
      monto: 1000,
      fecha: null,
      fecha_vencimiento: '2026-12-31',
      pagado: false,
    });

    const res = await cambiarRegla({ dia_vencimiento: 20 });
    expect(res.status).toBe(200);

    const mov = await Movimiento.findById(id).lean();
    expect(mov.fecha_vencimiento).toBe('2026-12-31');
  });

  it('una factura impaga con fecha vacía conserva su fecha_vencimiento', async () => {
    const id = await Counter.next('movimientos');
    await Movimiento.create({
      _id: id,
      subrubro_id: subrubroId,
      tipo: 'factura',
      monto: 1000,
      fecha: '',
      fecha_vencimiento: '2026-12-31',
      pagado: false,
    });

    await cambiarRegla({ dia_vencimiento: 20 });

    const mov = await Movimiento.findById(id).lean();
    expect(mov.fecha_vencimiento).toBe('2026-12-31');
  });

  it('una factura impaga con fecha se recalcula con la regla nueva', async () => {
    const id = await Counter.next('movimientos');
    await Movimiento.create({
      _id: id,
      subrubro_id: subrubroId,
      tipo: 'factura',
      monto: 1000,
      fecha: '2026-03-01',
      fecha_vencimiento: '2026-03-11',
      pagado: false,
    });

    await cambiarRegla({ dia_vencimiento: 20 });

    const mov = await Movimiento.findById(id).lean();
    expect(mov.fecha_vencimiento).toBe('2026-03-21');
  });
});
