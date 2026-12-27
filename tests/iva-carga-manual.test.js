const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const { IvaCompra, IvaConfig, User } = require('../models');
const { invalidarUsuario } = require('../middleware/authJwt');

setupTestDb();

const adminToken = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
const viewerToken = jwt.sign({ usuario: 'viewer', role: 'viewer', userId: 2 }, process.env.JWT_SECRET);

beforeEach(async () => {
  invalidarUsuario();
  await User.create([
    { _id: 1, usuario: 'admin', role: 'admin', activo: true },
    { _id: 2, usuario: 'viewer', role: 'viewer', activo: true },
  ]);
});

const admin = {
  get: u => request(app).get(u).set('Authorization', `Bearer ${adminToken}`),
  post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${adminToken}`).send(b),
  put: (u, b) => request(app).put(u).set('Authorization', `Bearer ${adminToken}`).send(b),
  del: u => request(app).delete(u).set('Authorization', `Bearer ${adminToken}`),
};
const binario = (r, cb) => {
  const c = [];
  r.on('data', x => c.push(x));
  r.on('end', () => cb(null, Buffer.concat(c)));
};

describe('IVA: configuración de columnas', () => {
  it('sin overrides, cada columna usa su nombre por defecto', async () => {
    const res = await admin.get('/api/iva/config');
    expect(res.status).toBe(200);
    expect(res.body.mapping).toEqual({});
    const imp = res.body.columns.find(c => c.key === 'imp_total');
    expect(imp).toMatchObject({ default: 'Imp. Total', actual: 'Imp. Total', sum: true });
    expect(res.body.columns.find(c => c.key === 'percepcion_iva').sum).toBe(false);
  });

  it('guarda solo los nombres que difieren del default', async () => {
    const res = await admin.put('/api/iva/config', { mapping: { imp_total: 'Total Final', fecha: ' fecha ', iva_21: '' } });
    expect(res.status).toBe(200);
    expect(res.body.mapping).toEqual({ imp_total: 'Total Final' });
    expect((await IvaConfig.findById('main').lean()).mapping).toEqual({ imp_total: 'Total Final' });
    const cfg = await admin.get('/api/iva/config');
    expect(cfg.body.columns.find(c => c.key === 'imp_total').actual).toBe('Total Final');
  });
});

describe('IVA: compras cargadas a mano', () => {
  it('parsea fecha DD/MM/AAAA y montos con formato argentino; la percepción va aparte', async () => {
    const res = await admin.post('/api/iva/compras', {
      fecha: '05/07/2026',
      razon_social: ' Proveedor SA ',
      imp_total: '$ 1.210,50',
      total_iva: '210,50',
      percepcion_iva: '30',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      fecha: '2026-07-05',
      mes: '2026-07',
      razon_social: 'Proveedor SA',
      imp_total: 1210.5,
      total_iva: 210.5,
      percepcion_iva: 30,
      lote: 'manual',
      archivo: 'Carga manual',
      dedup_key: '2026-07-05|proveedorsa|121050',
    });
  });

  it('fecha inválida → 400', async () => {
    const res = await admin.post('/api/iva/compras', { fecha: 'mañana', imp_total: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Fecha inválida');
  });

  it('lista, agrupa por lote y borra por id o por lote', async () => {
    await admin.post('/api/iva/compras', { fecha: '2026-07-01', razon_social: 'A', imp_total: 100 });
    const b = (await admin.post('/api/iva/compras', { fecha: '2026-07-02', razon_social: 'B', imp_total: 200 })).body;
    await IvaCompra.create({
      _id: 90,
      fecha: '2026-07-03',
      mes: '2026-07',
      razon_social: 'C',
      imp_total: 50,
      lote: 'L1',
      archivo: 'julio.xlsx',
      created_at: '2026-07-03 10:00',
    });

    const lista = await admin.get('/api/iva/compras');
    expect(lista.body.map(c => c.razon_social)).toEqual(['C', 'B', 'A']);

    const lotes = await admin.get('/api/iva/compras/lotes');
    const porLote = Object.fromEntries(lotes.body.map(l => [l.lote, [l.filas, l.imp_total]]));
    expect(porLote).toEqual({ manual: [2, 300], L1: [1, 50] });

    expect((await admin.del(`/api/iva/compras/${b.id}`)).body).toEqual({ ok: true });
    expect((await admin.del('/api/iva/compras?lote=L1')).body).toEqual({ ok: true, eliminadas: 1 });
    expect(await IvaCompra.countDocuments()).toBe(1);
    expect((await admin.del('/api/iva/compras')).body).toEqual({ ok: true, eliminadas: 1 });
  });
});

describe('IVA: ventas y créditos fiscales', () => {
  it('ventas: valida, edita y borra', async () => {
    expect((await admin.post('/api/iva/ventas', { fecha: '', total: 100 })).status).toBe(400);
    expect((await admin.post('/api/iva/ventas', { fecha: '2026-07-01', total: 0 })).body.error).toBe('El monto debe ser mayor a 0');

    const v = (await admin.post('/api/iva/ventas', { fecha: '2026-07-01', total: '1.000,00', concepto: ' julio ' })).body;
    expect(v).toMatchObject({ mes: '2026-07', total: 1000, concepto: 'julio' });

    expect((await admin.put(`/api/iva/ventas/${v.id}`, { fecha: 'nada' })).status).toBe(400);
    expect((await admin.put(`/api/iva/ventas/${v.id}`, { fecha: '2026-08-10', total: 1500 })).body).toEqual({ ok: true });
    const [editada] = (await admin.get('/api/iva/ventas')).body;
    expect(editada).toMatchObject({ fecha: '2026-08-10', mes: '2026-08', total: 1500 });

    await admin.del(`/api/iva/ventas/${v.id}`);
    expect((await admin.get('/api/iva/ventas')).body).toEqual([]);
  });

  it('créditos: redondea a 2 decimales, 404 si no existe, y se listan', async () => {
    const c = (await admin.post('/api/iva/creditos', { fecha: '2026-07-01', monto: '10,555' })).body;
    expect(c.monto).toBe(10.56);
    expect((await admin.put('/api/iva/creditos/999', { monto: 5 })).status).toBe(404);
    expect((await admin.put(`/api/iva/creditos/${c.id}`, { monto: 0 })).status).toBe(400);
    expect((await admin.get('/api/iva/creditos')).body).toHaveLength(1);
  });
});

describe('IVA: saldo mensual', () => {
  beforeEach(async () => {
    await admin.post('/api/iva/ventas', { fecha: '2026-07-10', total: 1000 });
    await admin.post('/api/iva/compras', { fecha: '2026-07-05', razon_social: 'A', imp_total: 1210, total_iva: 210, percepcion_iva: 30, ingresos_brutos: 40 });
    await admin.post('/api/iva/creditos', { fecha: '2026-07-20', monto: 60 });
  });

  it('diferencia = (ventas − IVA compras) − percepción IVA − créditos; IIBB no entra', async () => {
    const res = await admin.get('/api/iva/resumen');
    expect(res.status).toBe(200);
    const julio = res.body.meses.find(m => m.mes === '2026-07');
    expect(julio.diferencia_calculada).toBe(700);
    expect(julio.diferencia).toBe(700);
  });

  it('ajuste manual: valida mes y monto, pisa el saldo y al quitarlo vuelve al calculado', async () => {
    expect((await admin.put('/api/iva/ajuste/julio', { monto: 1 })).status).toBe(400);
    expect((await admin.put('/api/iva/ajuste/2026-07', {})).body.error).toBe('El monto es obligatorio');
    expect((await admin.del('/api/iva/ajuste/2026-13x')).status).toBe(400);

    const aj = await admin.put('/api/iva/ajuste/2026-07', { monto: '500' });
    expect(aj.body).toMatchObject({ ok: true, mes: '2026-07', anterior: 700, diferencia_calculada: 700, diferencia_ajustada: 500, ajustada_por: 'admin' });
    const julio = (await admin.get('/api/iva/resumen')).body.meses.find(m => m.mes === '2026-07');
    expect(julio.diferencia).toBe(500);

    expect((await admin.del('/api/iva/ajuste/2026-07')).body).toEqual({ ok: true, mes: '2026-07', diferencia: 700 });
  });

  it('exporta el resumen en PDF', async () => {
    await admin.put('/api/iva/ajuste/2026-07', { monto: 500 });
    const res = await admin.get('/api/iva/export-resumen-pdf').buffer(true).parse(binario);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('pdf');
    expect(res.body.slice(0, 4).toString()).toBe('%PDF');
  });
});

describe('IVA: un viewer solo lee', () => {
  it('lee el resumen pero no puede cargar, editar ni borrar (403)', async () => {
    const auth = { Authorization: `Bearer ${viewerToken}` };
    expect((await request(app).get('/api/iva/resumen').set(auth)).status).toBe(200);
    expect((await request(app).put('/api/iva/config').set(auth).send({ mapping: {} })).status).toBe(403);
    expect((await request(app).post('/api/iva/compras').set(auth).send({ fecha: '2026-07-01' })).status).toBe(403);
    expect((await request(app).delete('/api/iva/compras').set(auth)).status).toBe(403);
    expect((await request(app).post('/api/iva/ventas').set(auth).send({ fecha: '2026-07-01', total: 1 })).status).toBe(403);
    expect((await request(app).post('/api/iva/creditos').set(auth).send({ fecha: '2026-07-01', monto: 1 })).status).toBe(403);
    expect((await request(app).put('/api/iva/ajuste/2026-07').set(auth).send({ monto: 1 })).status).toBe(403);
    expect(await IvaCompra.countDocuments()).toBe(0);
  });
});
