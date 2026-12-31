const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const { AppConfig, User } = require('../models');

setupTestDb();

const token = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
const auth = req => req.set('Authorization', `Bearer ${token}`);
const pedir = () => auth(request(app).get('/api/config'));

const INICIAL = { _id: 'main', __v: 0, id: 'main', email_alertas: '', alertas_activas: false, dias_anticipacion: 7, dashboard_tablas: [] };

beforeEach(async () => {
  await User.create({ _id: 1, usuario: 'admin', role: 'admin', activo: true });
});

describe('Configuración en una base nueva', () => {
  it('el primer pedido la crea con los valores iniciales', async () => {
    const res = await pedir();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(INICIAL);
    expect(await AppConfig.countDocuments()).toBe(1);
  });

  it('dos pedidos a la vez reciben la misma configuración', async () => {
    // Varias rondas: el choque depende de que los dos pedidos se crucen.
    for (let ronda = 0; ronda < 10; ronda++) {
      await AppConfig.deleteMany({});
      const respuestas = await Promise.all([pedir(), pedir()]);
      expect(respuestas.map(r => r.status)).toEqual([200, 200]);
      for (const r of respuestas) expect(r.body).toEqual(INICIAL);
      expect(await AppConfig.countDocuments()).toBe(1);
    }
  });

  it('leer y guardar a la vez no pierde lo guardado', async () => {
    for (let ronda = 0; ronda < 10; ronda++) {
      await AppConfig.deleteMany({});
      const [lectura, guardado] = await Promise.all([pedir(), auth(request(app).put('/api/config')).send({ dias_anticipacion: 15 })]);
      expect([lectura.status, guardado.status]).toEqual([200, 200]);
      expect((await pedir()).body).toEqual({ ...INICIAL, dias_anticipacion: 15 });
    }
  });

  it('leer no pisa una configuración existente', async () => {
    await AppConfig.create({ _id: 'main', email_alertas: 'prueba@example.com', dashboard_tablas: [3] });
    expect((await pedir()).body).toEqual({ ...INICIAL, email_alertas: 'prueba@example.com', dashboard_tablas: [3] });
  });
});
