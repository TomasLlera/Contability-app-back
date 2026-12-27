const { setupTestDb } = require('./setup');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const app = require('../server');
const { User, Counter } = require('../models');
const { payloadToken, invalidarUsuario } = require('../middleware/authJwt');

setupTestDb();

let sup, adm, vie;

async function mkUser(usuario, role) {
  const id = await Counter.next('users');
  const u = await User.create({ _id: id, usuario, password_hash: await bcrypt.hash('clave123', 4), role, activo: true });
  return { id, token: jwt.sign(payloadToken(u.toObject()), process.env.JWT_SECRET, { expiresIn: '7d' }) };
}

const como = (quien) => ({
  get: (url) => request(app).get(url).set('Authorization', `Bearer ${quien.token}`),
  post: (url, body) => request(app).post(url).set('Authorization', `Bearer ${quien.token}`).send(body),
  put: (url, body) => request(app).put(url).set('Authorization', `Bearer ${quien.token}`).send(body),
  del: (url) => request(app).delete(url).set('Authorization', `Bearer ${quien.token}`),
});

beforeEach(async () => {
  // Cada test reusa los mismos _id: se limpia la caché de sesiones para que no arrastre
  // el token_version de un usuario del test anterior.
  invalidarUsuario();
  sup = await mkUser('jefe', 'superadmin');
  adm = await mkUser('empleado', 'admin');
  vie = await mkUser('mirada', 'viewer');
});

describe('Gestión de usuarios: solo el superadmin', () => {
  it('admin no puede crear, editar, borrar ni cambiar la contraseña de otro (403)', async () => {
    const a = como(adm);
    expect((await a.post('/api/users', { usuario: 'nuevo', password: 'clave123' })).status).toBe(403);
    expect((await a.put(`/api/users/${vie.id}`, { role: 'admin' })).status).toBe(403);
    expect((await a.del(`/api/users/${vie.id}`)).status).toBe(403);
    expect((await a.put(`/api/users/${vie.id}/password`, { password: 'otra123' })).status).toBe(403);
    expect((await User.findById(vie.id).lean()).role).toBe('viewer');
  });

  it('viewer no puede ni listar usuarios (403)', async () => {
    const res = await como(vie).get('/api/users');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Se requiere rol administrador');
  });

  it('la lista de usuarios nunca trae password_hash', async () => {
    const res = await como(sup).get('/api/users');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    for (const u of res.body) expect(u).not.toHaveProperty('password_hash');
  });

  it('el superadmin crea usuarios: normaliza el nombre, por defecto viewer', async () => {
    const res = await como(sup).post('/api/users', { usuario: '  NuEvo ', password: 'clave123' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ usuario: 'nuevo', role: 'viewer', activo: true });
  });

  it('crear: valida datos, rol y duplicados (400)', async () => {
    const s = como(sup);
    expect((await s.post('/api/users', { usuario: 'x' })).status).toBe(400);
    expect((await s.post('/api/users', { usuario: 'x', password: '123' })).status).toBe(400);
    expect((await s.post('/api/users', { usuario: 'x', password: 'clave123', role: 'dios' })).status).toBe(400);
    const dup = await s.post('/api/users', { usuario: 'Empleado', password: 'clave123' });
    expect(dup.status).toBe(400);
    expect(dup.body.error).toBe('El usuario ya existe');
  });

  it('editar o borrar un usuario inexistente → 404', async () => {
    expect((await como(sup).put('/api/users/999', { role: 'admin' })).status).toBe(404);
    expect((await como(sup).del('/api/users/999')).status).toBe(404);
  });

  it('editar sin cambios → 400', async () => {
    expect((await como(sup).put(`/api/users/${adm.id}`, {})).status).toBe(400);
  });

  it('el único superadmin no se puede bajar de rol, desactivar ni borrar', async () => {
    const s = como(sup);
    expect((await s.put(`/api/users/${sup.id}`, { role: 'admin' })).status).toBe(400);
    expect((await s.put(`/api/users/${sup.id}`, { activo: false })).status).toBe(400);
    const del = await s.del(`/api/users/${sup.id}`);
    expect(del.status).toBe(400);
    expect(del.body.error).toBe('No podés eliminar el único Super Administrador');
    expect(await User.findById(sup.id)).toBeTruthy();
  });

  it('con otro superadmin activo, sí se puede bajar de rol al primero', async () => {
    await como(sup).put(`/api/users/${adm.id}`, { role: 'superadmin' });
    const res = await como(sup).put(`/api/users/${sup.id}`, { role: 'admin' });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('admin');
  });

  it('cambiar la contraseña de otro corta su sesión vieja', async () => {
    const res = await como(sup).put(`/api/users/${adm.id}/password`, { password: 'nueva123' });
    expect(res.status).toBe(200);
    expect((await como(adm).get('/api/users')).status).toBe(401);
    const login = await request(app).post('/api/auth/login').send({ usuario: 'empleado', password: 'nueva123' });
    expect(login.status).toBe(200);
  });

  it('cambiar la contraseña de otro valida el largo (400)', async () => {
    expect((await como(sup).put(`/api/users/${adm.id}/password`, { password: '123' })).status).toBe(400);
  });
});

describe('El superadmin también pasa los controles de admin', () => {
  it('puede cambiar la configuración, igual que un admin; un viewer no', async () => {
    expect((await como(sup).put('/api/config', { dias_anticipacion: 5 })).status).toBe(200);
    expect((await como(adm).put('/api/config', { dias_anticipacion: 6 })).status).toBe(200);
    expect((await como(vie).put('/api/config', { dias_anticipacion: 7 })).status).toBe(403);
  });
});
