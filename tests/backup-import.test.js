const { setupTestDb } = require('./setup');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const AdmZip = require('adm-zip');
const app = require('../server');
const { User, Counter, Local, Rubro, Subrubro, Movimiento, Audit } = require('../models');

setupTestDb();

let superToken, adminToken, viewerToken, superId;

const binario = (r, cb) => {
  const c = [];
  r.on('data', x => c.push(x));
  r.on('end', () => cb(null, Buffer.concat(c)));
};

async function mkUser(usuario, role) {
  const id = await Counter.next('users');
  await User.create({ _id: id, usuario, password_hash: await bcrypt.hash('clave123', 4), role, activo: true });
  return { id, token: jwt.sign({ usuario, role, userId: id }, process.env.JWT_SECRET, { expiresIn: '7d' }) };
}

async function bootstrap() {
  ({ id: superId, token: superToken } = await mkUser('jefe', 'superadmin'));
  ({ token: adminToken } = await mkUser('empleado', 'admin'));
  ({ token: viewerToken } = await mkUser('mirada', 'viewer'));
  await Local.create({ _id: await Counter.next('locales'), nombre: 'Local', icon: '🏠' });
  await Rubro.create({ _id: await Counter.next('rubros'), nombre: 'Proveedores', local_id: 1 });
  await Subrubro.create({ _id: await Counter.next('subrubros'), rubro_id: 1, nombre: 'Proveedor A', monto_base: 0 });
}

const exportar = (token = superToken) => request(app).get('/api/backup/export').set('Authorization', `Bearer ${token}`).buffer(true).parse(binario);

const importar = (buf, nombre, mode, token = superToken) => {
  const r = request(app).post('/api/backup/import').set('Authorization', `Bearer ${token}`);
  if (mode) r.field('mode', mode);
  return r.attach('file', buf, nombre);
};

const json = obj => Buffer.from(JSON.stringify(obj));

describe('Backup: export', () => {
  beforeEach(bootstrap);

  it('el ZIP trae metadata, README, backup.json y un archivo por sector', async () => {
    const res = await exportar();
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="backup_\d{4}_\d{2}_\d{2}\.zip"$/);

    const zip = new AdmZip(res.body);
    const nombres = zip.getEntries().map(e => e.entryName);
    for (const f of [
      'metadata.json',
      'README.txt',
      'backup.json',
      'locales.json',
      'subrubros.json',
      'movimientos.json',
      'usuarios.json',
      'counters.json',
      'iva_compras.json',
    ]) {
      expect(nombres).toContain(f);
    }

    const metadata = JSON.parse(zip.readAsText('metadata.json'));
    expect(metadata.version).toBe(1);
    expect(metadata.generatedBy).toBe('jefe');
    expect(metadata.counts.subrubros).toBe(1);
    expect(metadata.counts.usuarios).toBe(3);

    const dump = JSON.parse(zip.readAsText('backup.json'));
    expect(dump.version).toBe(1);
    expect(dump.data.Subrubro[0].nombre).toBe('Proveedor A');
  });

  it('los usuarios salen sin password_hash, en backup.json y en usuarios.json', async () => {
    const zip = new AdmZip((await exportar()).body);
    const usuarios = JSON.parse(zip.readAsText('usuarios.json'));
    const enDump = JSON.parse(zip.readAsText('backup.json')).data.User;
    expect(usuarios).toHaveLength(3);
    for (const u of [...usuarios, ...enDump]) expect(u).not.toHaveProperty('password_hash');
  });

  it('deja registro en la auditoría', async () => {
    await exportar();
    const a = await Audit.findOne({ recurso: 'backup_export' }).lean();
    expect(a).toBeTruthy();
    expect(a.usuario).toBe('jefe');
    expect(a.user_id).toBe(superId);
    expect(a.diff.counts.subrubros).toBe(1);
  });

  it('admin y viewer reciben 403; sin token, 401', async () => {
    expect((await exportar(adminToken)).status).toBe(403);
    expect((await exportar(viewerToken)).status).toBe(403);
    expect((await request(app).get('/api/backup/export')).status).toBe(401);
  });
});

describe('Backup: import', () => {
  beforeEach(bootstrap);

  it('sin archivo → 400', async () => {
    const res = await request(app).post('/api/backup/import').set('Authorization', `Bearer ${superToken}`).field('mode', 'merge');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Subí un archivo/);
  });

  it('un ZIP sin backup.json → 400', async () => {
    const zip = new AdmZip();
    zip.addFile('otra-cosa.json', json({}));
    const res = await importar(zip.toBuffer(), 'backup.zip', 'merge');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no contiene backup\.json/);
  });

  it('un JSON sin colecciones conocidas → 400', async () => {
    const res = await importar(json({ data: { NoExiste: [] } }), 'b.json', 'merge');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/ninguna colección reconocida/);
  });

  it('acepta un JSON suelto con las colecciones en la raíz', async () => {
    const res = await importar(json({ Subrubro: [{ _id: 50, rubro_id: 1, nombre: 'Suelto', monto_base: 0 }] }), 'b.json', 'merge');
    expect(res.status).toBe(200);
    expect(res.body.importado.Subrubro).toBe(1);
    expect((await Subrubro.findById(50).lean()).nombre).toBe('Suelto');
  });

  it('merge: actualiza por _id y conserva lo que no viene en el backup', async () => {
    const res = await importar(
      json({
        data: {
          Subrubro: [
            { _id: 1, rubro_id: 1, nombre: 'Renombrado', monto_base: 0 },
            { _id: 2, rubro_id: 1, nombre: 'Nuevo', monto_base: 0 },
          ],
        },
      }),
      'b.json',
      'merge'
    );
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('merge');
    expect((await Subrubro.findById(1).lean()).nombre).toBe('Renombrado');
    expect(await Subrubro.countDocuments()).toBe(2);
    expect(await Local.countDocuments()).toBe(1);
  });

  it('sin mode, el import es merge', async () => {
    const res = await importar(json({ data: { Subrubro: [] } }), 'b.json');
    expect(res.body.mode).toBe('merge');
    expect(await Subrubro.countDocuments()).toBe(1);
  });

  it('replace: borra cada colección presente antes de cargar la del backup', async () => {
    await Movimiento.create({ _id: 1, subrubro_id: 1, tipo: 'factura', monto: 100, fecha: '2026-07-01' });
    const res = await importar(json({ data: { Subrubro: [{ _id: 7, rubro_id: 1, nombre: 'Único', monto_base: 0 }] } }), 'b.json', 'replace');
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('replace');
    const subs = await Subrubro.find().lean();
    expect(subs.map(s => s._id)).toEqual([7]);
    // Las colecciones que no vienen en el backup no se tocan.
    expect(await Movimiento.countDocuments()).toBe(1);
  });

  it('nunca importa usuarios, auditoría ni contadores', async () => {
    const res = await importar(
      json({
        data: {
          User: [{ _id: 99, usuario: 'intruso', role: 'superadmin', activo: true }],
          Audit: [{ _id: 999, usuario: 'x', accion: 'create', recurso: 'falso' }],
          Counter: [{ _id: 'subrubros', seq: 1 }],
          Subrubro: [{ _id: 30, rubro_id: 1, nombre: 'Treinta', monto_base: 0 }],
        },
      }),
      'b.json',
      'replace'
    );
    expect(res.status).toBe(200);
    expect(res.body.saltados).toEqual(expect.arrayContaining(['User', 'Audit', 'Counter']));
    expect(await User.findById(99)).toBeNull();
    expect(await User.countDocuments()).toBe(3);
    expect(await Audit.findById(999)).toBeNull();
    // El contador se recalcula con el _id máximo, no se copia del backup.
    expect((await Counter.findById('subrubros').lean()).seq).toBe(30);
  });

  it('el ZIP que genera el export se puede reimportar en replace', async () => {
    const zipBuf = (await exportar()).body;
    await Subrubro.updateOne({ _id: 1 }, { $set: { nombre: 'Cambiado después' } });
    const res = await importar(zipBuf, 'backup.zip', 'replace');
    expect(res.status).toBe(200);
    expect(res.body.importado.Subrubro).toBe(1);
    expect((await Subrubro.findById(1).lean()).nombre).toBe('Proveedor A');
  });

  it('deja registro en la auditoría con el modo y lo saltado', async () => {
    await importar(json({ data: { Subrubro: [], User: [] } }), 'b.json', 'replace');
    const a = await Audit.findOne({ recurso: 'backup_import' }).lean();
    expect(a.usuario).toBe('jefe');
    expect(a.accion).toBe('update');
    expect(a.diff.mode).toBe('replace');
    expect(a.diff.saltados).toContain('User');
  });

  it('admin y viewer reciben 403', async () => {
    const body = json({ data: { Subrubro: [] } });
    expect((await importar(body, 'b.json', 'replace', adminToken)).status).toBe(403);
    expect((await importar(body, 'b.json', 'replace', viewerToken)).status).toBe(403);
    expect(await Subrubro.countDocuments()).toBe(1);
  });
});
