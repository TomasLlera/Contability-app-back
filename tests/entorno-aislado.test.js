const { setupTestDb } = require('./setup');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const app = require('../server');
const { User, Counter, AppConfig } = require('../models');

setupTestDb();

describe('Entorno de tests aislado del .env real', () => {
  it('dotenv no carga nada: está reemplazado por el stub', () => {
    expect(require('dotenv').config()).toEqual({ parsed: {} });
  });

  it('RESEND_API_KEY está vacía', () => {
    expect(process.env.RESEND_API_KEY).toBe('');
  });

  it('las variables sensibles son las de tests/env.js, no las reales', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.JWT_SECRET).toBe('test-secret-of-at-least-32-characters-long');
    expect(process.env.MONGODB_URI).toBe('mongodb://placeholder/test');
    expect(process.env.ADMIN_USER).toBe('');
    expect(process.env.ADMIN_PASSWORD).toBe('');
  });

  it('el email de prueba no sale: responde 500 sin RESEND_API_KEY', async () => {
    const id = await Counter.next('users');
    await User.create({ _id: id, usuario: 'admin', password_hash: await bcrypt.hash('x', 4), role: 'admin', activo: true });
    const token = jwt.sign({ usuario: 'admin', role: 'admin', userId: id }, process.env.JWT_SECRET);
    await AppConfig.create({ _id: 'main', email_alertas: 'alertas@example.com' });

    const res = await request(app).post('/api/config/test-email').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/RESEND_API_KEY/);
  });
});
