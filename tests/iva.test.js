const { setupTestDb } = require('./setup');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const app = require('../server');
const { IvaCompra, IvaConfig, User } = require('../models');

setupTestDb();

// Firmamos los tokens directo (sin /auth/login) para no toparnos con el rate-limit
// del login, que se satura al hacer muchos logins en una misma suite.
const adminToken = jwt.sign({ usuario: 'admin', role: 'admin', userId: 1 }, process.env.JWT_SECRET);
const viewerToken = jwt.sign({ usuario: 'viewer', role: 'viewer', userId: 2 }, process.env.JWT_SECRET);

// El middleware JWT confirma que el usuario del token exista y esté activo.
beforeEach(async () => {
  await User.create([
    { _id: 1, usuario: 'admin', role: 'admin', activo: true },
    { _id: 2, usuario: 'viewer', role: 'viewer', activo: true },
  ]);
});

const HEADERS = [
  'Fecha',
  'Tipo',
  'Documento',
  'Nro Doc Emisor',
  'Razon Social',
  'IVA 21',
  'Neto Grav. 21%',
  'Neto Gravado',
  'Otros Atributos',
  'Total IVA',
  'Imp. Total',
];

// Construye un buffer .xlsx a partir de filas (arrays). `titleRows` agrega filas de título arriba del header.
function buildXlsx(dataRows, { titleRows = 0, sheetName = 'Compras' } = {}) {
  const aoa = [];
  for (let i = 0; i < titleRows; i++) aoa.push([`TITULO ${i + 1}`]);
  aoa.push(HEADERS);
  aoa.push(...dataRows);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const FILA_MARZO_1 = ['05/03/2024', 'Factura A', 'CUIT', '30-111', 'PROV S.A.', '21000', '100000', '100000', '', '21000', '121000'];
const FILA_MARZO_2 = ['18/03/2024', 'Factura B', 'CUIT', '30-222', 'OTRO SRL', '10500', '50000', '50000', 'x', '10500', '60500'];
const FILA_ABRIL_1 = ['10/04/2024', 'Factura A', 'CUIT', '30-111', 'PROV S.A.', '4200', '20000', '20000', '', '4200', '24200'];

const importExcel = (token, buffer, name = 'compras.xlsx', sheet) => {
  let req = request(app).post('/api/iva/compras/import').set('Authorization', `Bearer ${token}`).attach('file', buffer, name);
  if (sheet) req = req.field('sheet', sheet);
  return req;
};

describe('IVA — Compras (import Excel)', () => {
  it('viewer no puede importar (403)', async () => {
    const res = await importExcel(viewerToken, buildXlsx([FILA_MARZO_1]));
    expect(res.status).toBe(403);
  });

  it('parsea todas las columnas y agrupa por mes', async () => {
    const res = await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_MARZO_2]));
    expect(res.status).toBe(200);
    expect(res.body.importadas).toBe(2);

    const filas = await IvaCompra.find({}).sort({ fecha: 1 }).lean();
    expect(filas).toHaveLength(2);
    const f = filas[0];
    expect(f.fecha).toBe('2024-03-05');
    expect(f.mes).toBe('2024-03');
    expect(f.razon_social).toBe('PROV S.A.');
    expect(f.tipo).toBe('Factura A');
    expect(f.nro_doc).toBe('30-111');
    expect(f.iva_21).toBe(21000);
    expect(f.neto_gravado).toBe(100000);
    expect(f.total_iva).toBe(21000);
    expect(f.imp_total).toBe(121000);
  });

  it('detecta la fila de encabezado cuando hay filas de título (AFIP)', async () => {
    const res = await importExcel(adminToken, buildXlsx([FILA_MARZO_1], { titleRows: 2 }), 'afip.xlsx', 'Compras');
    expect(res.status).toBe(200);
    expect(res.body.importadas).toBe(1);
    const f = await IvaCompra.findOne({}).lean();
    expect(f.imp_total).toBe(121000);
    expect(f.razon_social).toBe('PROV S.A.');
  });

  it('acumula múltiples archivos sin reemplazar', async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_MARZO_2]), 'marzo.xlsx');
    const res = await importExcel(adminToken, buildXlsx([FILA_ABRIL_1]), 'abril.xlsx');
    expect(res.body.importadas).toBe(1);
    expect(await IvaCompra.countDocuments()).toBe(3);
  });

  it('omite duplicados (misma fecha + razón social + imp. total)', async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_MARZO_2]), 'a.xlsx');
    // Reimportar el mismo contenido → todo duplicado
    const res = await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_MARZO_2]), 'b.xlsx');
    expect(res.body.importadas).toBe(0);
    expect(res.body.duplicadas).toBe(2);
    expect(await IvaCompra.countDocuments()).toBe(2);

    // Archivo con 1 repetida + 1 nueva
    const res2 = await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_ABRIL_1]), 'c.xlsx');
    expect(res2.body.importadas).toBe(1);
    expect(res2.body.duplicadas).toBe(1);
  });

  it('expone los lotes con archivo y cantidad de filas', async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_MARZO_2]), 'marzo.xlsx');
    const res = await request(app).get('/api/iva/compras/lotes').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].archivo).toBe('marzo.xlsx');
    expect(res.body[0].filas).toBe(2);
    expect(res.body[0].imp_total).toBe(181500);
  });

  it('borra un lote por su id', async () => {
    const imp = await importExcel(adminToken, buildXlsx([FILA_MARZO_1]), 'm.xlsx');
    const lote = imp.body.lote;
    const del = await request(app).delete('/api/iva/compras').query({ lote }).set('Authorization', `Bearer ${adminToken}`);
    expect(del.status).toBe(200);
    expect(await IvaCompra.countDocuments()).toBe(0);
  });
});

describe('IVA — Percepción IVA e Ingresos Brutos', () => {
  const crearCompra = body => request(app).post('/api/iva/compras').set('Authorization', `Bearer ${adminToken}`).send(body);

  it('carga manual guarda las percepciones sin tocar los totales del comprobante', async () => {
    const res = await crearCompra({
      fecha: '15/06/2026',
      tipo: 'Factura A',
      razon_social: 'PROV S.A.',
      neto_gravado: 100000,
      iva_21: 21000,
      total_iva: 21000,
      imp_total: 121000,
      percepcion_iva: 5000,
      ingresos_brutos: 3000,
    });
    expect(res.status).toBe(200);
    const f = await IvaCompra.findById(res.body.id).lean();
    expect(f.percepcion_iva).toBe(5000);
    expect(f.ingresos_brutos).toBe(3000);
    // Los totales del comprobante NO incluyen las percepciones
    expect(f.imp_total).toBe(121000);
    expect(f.total_iva).toBe(21000);
    expect(f.neto_gravado).toBe(100000);
  });

  it('el resumen acumula percepciones por mes y resta solo la de IVA', async () => {
    await crearCompra({ fecha: '05/06/2026', razon_social: 'A', total_iva: 21000, imp_total: 121000, percepcion_iva: 5000, ingresos_brutos: 3000 });
    await crearCompra({ fecha: '20/06/2026', razon_social: 'B', total_iva: 10000, imp_total: 60000, percepcion_iva: 2000, ingresos_brutos: 1000 });

    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    const junio = res.body.meses.find(m => m.mes === '2026-06');
    expect(junio.compras.percepcion_iva).toBe(7000);
    expect(junio.compras.ingresos_brutos).toBe(4000);
    // El Imp. Total del comprobante sigue sin incluirlas...
    expect(junio.compras.imp_total).toBe(181000);
    // ...el saldo resta la percepción de IVA, pero NO Ingresos Brutos (impuesto
    // provincial: se informa nomás): (0 - 31000) - 7000 - 0 créditos = -38000
    expect(junio.diferencia).toBe(-38000);
    expect(junio.diferencia_calculada).toBe(-38000);
    expect(res.body.totales.compras_percepcion_iva).toBe(7000);
    expect(res.body.totales.compras_ingresos_brutos).toBe(4000);
  });

  it('importa percepciones desde Excel cuando se mapea la columna', async () => {
    const headers = [...HEADERS, 'Percepción IVA', 'Ingresos Brutos'];
    const aoa = [headers, ['12/06/2026', 'Factura A', 'CUIT', '30-1', 'PROV', '21000', '100000', '100000', '', '21000', '121000', '5000', '3000']];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Compras');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const res = await importExcel(adminToken, buffer, 'perc.xlsx');
    expect(res.body.importadas).toBe(1);
    const f = await IvaCompra.findOne({}).lean();
    expect(f.percepcion_iva).toBe(5000);
    expect(f.ingresos_brutos).toBe(3000);
    expect(f.imp_total).toBe(121000); // sin alterar
  });
});

describe('IVA — Config de columnas', () => {
  it('devuelve las 13 columnas con sus defaults', async () => {
    const res = await request(app).get('/api/iva/config').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.columns).toHaveLength(13);
    expect(res.body.columns.find(c => c.key === 'imp_total').default).toBe('Imp. Total');
    // Las percepciones existen como columnas mapeables pero no se suman a los totales.
    expect(res.body.columns.find(c => c.key === 'percepcion_iva').sum).toBe(false);
    expect(res.body.columns.find(c => c.key === 'ingresos_brutos').sum).toBe(false);
  });

  it('guarda overrides solo cuando difieren del default', async () => {
    await request(app)
      .put('/api/iva/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mapping: { razon_social: 'Proveedor X', imp_total: 'Imp. Total' } });
    const cfg = await IvaConfig.findById('main').lean();
    expect(cfg.mapping.razon_social).toBe('Proveedor X'); // distinto del default → guardado
    expect(cfg.mapping.imp_total).toBeUndefined(); // igual al default → no guardado
  });

  it('viewer no puede guardar config (403)', async () => {
    const res = await request(app).put('/api/iva/config').set('Authorization', `Bearer ${viewerToken}`).send({ mapping: {} });
    expect(res.status).toBe(403);
  });
});

describe('IVA — Ventas (carga manual)', () => {
  it('crea una venta y la agrupa por mes', async () => {
    const res = await request(app)
      .post('/api/iva/ventas')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ fecha: '2024-03-20', total: 200000, concepto: 'Ventas marzo' });
    expect(res.status).toBe(200);
    expect(res.body.mes).toBe('2024-03');
    expect(res.body.total).toBe(200000);
  });

  it('rechaza monto 0 o fecha inválida', async () => {
    const r1 = await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: '2024-03-20', total: 0 });
    expect(r1.status).toBe(400);
    const r2 = await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: 'no-fecha', total: 100 });
    expect(r2.status).toBe(400);
  });

  it('viewer no puede cargar ventas (403)', async () => {
    const res = await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${viewerToken}`).send({ fecha: '2024-03-20', total: 100 });
    expect(res.status).toBe(403);
  });
});

describe('IVA — Saldo mensual (resumen)', () => {
  it('calcula el saldo del mes y los totales', async () => {
    // Sin percepciones ni créditos, el saldo es (ventas - IVA compras).
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_MARZO_2, FILA_ABRIL_1]), 'todo.xlsx');
    await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: '2024-03-20', total: 200000 });
    await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: '2024-04-15', total: 15000 });

    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);

    const marzo = res.body.meses.find(m => m.mes === '2024-03');
    const abril = res.body.meses.find(m => m.mes === '2024-04');
    expect(marzo.compras.imp_total).toBe(181500);
    expect(marzo.compras.total_iva).toBe(31500);
    expect(marzo.ventas).toBe(200000);
    expect(marzo.diferencia).toBe(168500); // ventas 200000 - IVA compras 31500
    expect(abril.diferencia).toBe(10800); // ventas 15000 - IVA compras 4200
    // Sin ajuste manual, el efectivo es el calculado y no hay marcas de ajuste.
    expect(marzo.diferencia_ajustada).toBeNull();
    expect(marzo.diferencia_calculada).toBe(168500);

    expect(res.body.totales.compras_imp_total).toBe(205700);
    expect(res.body.totales.ventas).toBe(215000);
    expect(res.body.totales.diferencia).toBe(179300); // 168500 + 10800
    expect(res.body.totales.meses_ajustados).toBe(0);
  });

  it('resta percepción de IVA y créditos fiscales, pero NO Ingresos Brutos', async () => {
    // Ventas 200000 − IVA compras 21000 − percep 5000 − créditos 10000 = 164000.
    // Los 3000 de IIBB se informan pero no tocan el saldo.
    await request(app)
      .post('/api/iva/compras')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ fecha: '05/03/2024', razon_social: 'A', total_iva: 21000, imp_total: 121000, percepcion_iva: 5000, ingresos_brutos: 3000 });
    await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: '2024-03-20', total: 200000 });
    await request(app)
      .post('/api/iva/creditos')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ fecha: '2024-03-25', monto: 10000, concepto: 'Saldo técnico' });

    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    const marzo = res.body.meses.find(m => m.mes === '2024-03');
    expect(marzo.creditos_fiscales).toBe(10000);
    expect(marzo.creditos_items).toBe(1);
    expect(marzo.compras.ingresos_brutos).toBe(3000); // se informa...
    expect(marzo.diferencia).toBe(164000); // ...pero no resta
    expect(res.body.totales.creditos_fiscales).toBe(10000);
  });

  it('Ingresos Brutos no mueve el saldo aunque cambie', async () => {
    await request(app)
      .post('/api/iva/compras')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ fecha: '05/03/2024', razon_social: 'A', total_iva: 1000, imp_total: 6000, ingresos_brutos: 99999 });
    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    const marzo = res.body.meses.find(m => m.mes === '2024-03');
    expect(marzo.compras.ingresos_brutos).toBe(99999);
    expect(marzo.diferencia).toBe(-1000); // solo (0 ventas - 1000 IVA compras)
  });

  it('un mes sin créditos cargados resta 0 (no rompe la cuenta)', async () => {
    await importExcel(adminToken, buildXlsx([FILA_ABRIL_1]), 'abril.xlsx');
    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    const abril = res.body.meses.find(m => m.mes === '2024-04');
    expect(abril.creditos_fiscales).toBe(0);
    expect(abril.diferencia).toBe(-4200); // 0 ventas - 4200 IVA compras - 0 - 0 - 0
    expect(Number.isFinite(abril.diferencia)).toBe(true);
  });

  it('meses vienen ordenados del más reciente al más antiguo', async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_ABRIL_1]), 'x.xlsx');
    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.meses[0].mes).toBe('2024-04');
    expect(res.body.meses[1].mes).toBe('2024-03');
  });

  it('las notas de crédito restan del total y se desglosan por tipo', async () => {
    // Marzo: Factura A 121000 + Nota de Crédito 60500 (resta) → neto 60500
    const NC_MARZO = ['20/03/2024', 'Nota de Crédito A', 'CUIT', '30-111', 'PROV S.A.', '10500', '50000', '50000', '', '10500', '60500'];
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, NC_MARZO]), 'nc.xlsx');

    const res = await request(app).get('/api/iva/resumen').set('Authorization', `Bearer ${adminToken}`);
    const marzo = res.body.meses.find(m => m.mes === '2024-03');
    expect(marzo.compras.imp_total).toBe(60500); // 121000 - 60500
    expect(marzo.compras.facturas).toBe(121000);
    expect(marzo.compras.notas_credito).toBe(60500);
    expect(marzo.compras.por_tipo['Nota de Crédito A'].es_nc).toBe(true);
    expect(marzo.compras.por_tipo['Factura A'].es_nc).toBe(false);

    expect(res.body.totales.compras_imp_total).toBe(60500);
    expect(res.body.totales.compras_notas_credito).toBe(60500);
    expect(res.body.tipos.find(t => t.tipo === 'Nota de Crédito A').es_nc).toBe(true);
  });
});

describe('IVA — Créditos fiscales', () => {
  const auth = req => req.set('Authorization', `Bearer ${adminToken}`);
  const crear = body => auth(request(app).post('/api/iva/creditos')).send(body);

  it('crea un crédito y lo agrupa por mes', async () => {
    const res = await crear({ fecha: '2026-09-10', monto: 12500.5, concepto: 'Retención sufrida' });
    expect(res.status).toBe(200);
    expect(res.body.mes).toBe('2026-09');
    expect(res.body.monto).toBe(12500.5);
    expect(res.body.concepto).toBe('Retención sufrida');
  });

  it('rechaza monto 0 o fecha inválida', async () => {
    const r1 = await crear({ fecha: '2026-09-10', monto: 0 });
    expect(r1.status).toBe(400);
    const r2 = await crear({ fecha: 'no-fecha', monto: 100 });
    expect(r2.status).toBe(400);
  });

  it('viewer no puede cargar créditos (403)', async () => {
    const res = await request(app).post('/api/iva/creditos').set('Authorization', `Bearer ${viewerToken}`).send({ fecha: '2026-09-10', monto: 100 });
    expect(res.status).toBe(403);
  });

  it('edita y elimina, y el acumulado del mes sigue el cambio', async () => {
    const c = await crear({ fecha: '2026-09-10', monto: 5000 });
    let { body } = await auth(request(app).get('/api/iva/resumen'));
    expect(body.meses.find(m => m.mes === '2026-09').creditos_fiscales).toBe(5000);

    // Editar el monto y mover el crédito de mes
    const upd = await auth(request(app).put(`/api/iva/creditos/${c.body.id}`)).send({ monto: 8000, fecha: '2026-10-02' });
    expect(upd.status).toBe(200);
    expect(upd.body.mes).toBe('2026-10');

    ({ body } = await auth(request(app).get('/api/iva/resumen')));
    expect(body.meses.find(m => m.mes === '2026-09')).toBeUndefined();
    expect(body.meses.find(m => m.mes === '2026-10').creditos_fiscales).toBe(8000);

    const del = await auth(request(app).delete(`/api/iva/creditos/${c.body.id}`));
    expect(del.status).toBe(200);
    ({ body } = await auth(request(app).get('/api/iva/resumen')));
    expect(body.meses.find(m => m.mes === '2026-10')).toBeUndefined();
  });

  it('varios créditos del mismo mes se acumulan', async () => {
    await crear({ fecha: '2026-09-05', monto: 1000 });
    await crear({ fecha: '2026-09-20', monto: 2500 });
    const { body } = await auth(request(app).get('/api/iva/resumen'));
    const sep = body.meses.find(m => m.mes === '2026-09');
    expect(sep.creditos_fiscales).toBe(3500);
    expect(sep.creditos_items).toBe(2);
  });
});

describe('IVA — Ajuste manual del saldo mensual', () => {
  const auth = req => req.set('Authorization', `Bearer ${adminToken}`);
  const mesDe = async mes => (await auth(request(app).get('/api/iva/resumen'))).body.meses.find(m => m.mes === mes);

  const sembrarMarzo = async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1]), 'm.xlsx'); // IVA compras 21000
    await auth(request(app).post('/api/iva/ventas')).send({ fecha: '2024-03-20', total: 50000 });
    // calculado = 50000 - 21000 = 29000
  };

  it('guarda el ajuste, conserva el calculado y marca quién/cuándo', async () => {
    await sembrarMarzo();
    expect((await mesDe('2024-03')).diferencia).toBe(29000);

    const res = await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 12345.67 });
    expect(res.status).toBe(200);
    expect(res.body.anterior).toBe(29000);

    const marzo = await mesDe('2024-03');
    expect(marzo.diferencia).toBe(12345.67); // efectivo = ajustado
    expect(marzo.diferencia_ajustada).toBe(12345.67);
    expect(marzo.diferencia_calculada).toBe(29000); // el calculado se sigue exponiendo
    expect(marzo.ajuste_base).toBe(29000); // valor original al ajustar
    expect(marzo.ajustada_por).toBe('admin');
    expect(marzo.ajustada_at).toBeTruthy();
  });

  it('el ajuste manda sobre los cambios posteriores de datos', async () => {
    await sembrarMarzo();
    await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 1000 });
    // Nueva venta: el calculado cambia, el efectivo sigue siendo el ajuste manual
    await auth(request(app).post('/api/iva/ventas')).send({ fecha: '2024-03-25', total: 10000 });

    const marzo = await mesDe('2024-03');
    expect(marzo.diferencia_calculada).toBe(39000);
    expect(marzo.diferencia).toBe(1000);
    expect(marzo.ajuste_base).toBe(29000); // el original del momento del ajuste
  });

  it('restaurar borra el ajuste y vuelve al calculado', async () => {
    await sembrarMarzo();
    await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 1 });
    expect((await mesDe('2024-03')).diferencia).toBe(1);

    const del = await auth(request(app).delete('/api/iva/ajuste/2024-03'));
    expect(del.status).toBe(200);
    expect(del.body.diferencia).toBe(29000);

    const marzo = await mesDe('2024-03');
    expect(marzo.diferencia).toBe(29000);
    expect(marzo.diferencia_ajustada).toBeNull();
  });

  it('acepta un ajuste negativo (saldo libre) y el 0', async () => {
    await sembrarMarzo();
    await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: -500 });
    expect((await mesDe('2024-03')).diferencia).toBe(-500);
    await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 0 });
    expect((await mesDe('2024-03')).diferencia).toBe(0);
  });

  it('rechaza mes inválido y monto vacío', async () => {
    const r1 = await auth(request(app).put('/api/iva/ajuste/2024-13')).send({ monto: 100 });
    expect(r1.status).toBe(400);
    const r2 = await auth(request(app).put('/api/iva/ajuste/marzo')).send({ monto: 100 });
    expect(r2.status).toBe(400);
    const r3 = await auth(request(app).put('/api/iva/ajuste/2024-03')).send({});
    expect(r3.status).toBe(400);
  });

  it('viewer no puede ajustar ni restaurar (403)', async () => {
    const v = req => req.set('Authorization', `Bearer ${viewerToken}`);
    expect((await v(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 1 })).status).toBe(403);
    expect((await v(request(app).delete('/api/iva/ajuste/2024-03'))).status).toBe(403);
  });

  it('un mes que solo tiene ajuste manual sigue apareciendo', async () => {
    await auth(request(app).put('/api/iva/ajuste/2027-01')).send({ monto: 7777 });
    const ene = await mesDe('2027-01');
    expect(ene).toBeDefined();
    expect(ene.diferencia).toBe(7777);
    expect(ene.diferencia_calculada).toBe(0);
  });

  it('registra el ajuste en auditoría con valor anterior y nuevo', async () => {
    await sembrarMarzo();
    await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 500 });
    await auth(request(app).put('/api/iva/ajuste/2024-03')).send({ monto: 900 });

    const { Audit } = require('../models');
    const entradas = await Audit.find({ recurso: 'iva_ajuste' }).sort({ _id: 1 }).lean();
    expect(entradas).toHaveLength(2);
    expect(entradas[0].usuario).toBe('admin');
    expect(entradas[0].recurso_id).toBe('2024-03');
    expect(entradas[0].diff.response.anterior).toBe(29000);
    expect(entradas[0].diff.payload.monto).toBe(500);
    // El segundo ajuste captura el estado previo (el ajuste anterior)
    expect(entradas[1].diff.before.diferencia_ajustada).toBe(500);
    expect(entradas[1].diff.response.diferencia_ajustada).toBe(900);
  });
});

describe('IVA — Export del cruce mensual', () => {
  it('exporta el cruce en Excel con datos cargados', async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_ABRIL_1]), 'todo.xlsx');
    await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: '2024-03-20', total: 200000 });

    const res = await request(app)
      .get('/api/iva/export-resumen')
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer()
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', c => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.body.length).toBeGreaterThan(0);
  });

  it('exporta el cruce en PDF con datos cargados', async () => {
    await importExcel(adminToken, buildXlsx([FILA_MARZO_1, FILA_ABRIL_1]), 'todo.xlsx');
    await request(app).post('/api/iva/ventas').set('Authorization', `Bearer ${adminToken}`).send({ fecha: '2024-03-20', total: 200000 });

    const res = await request(app)
      .get('/api/iva/export-resumen-pdf')
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer()
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', c => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body.slice(0, 4).toString()).toBe('%PDF');
  });
});

describe('IVA → Ventas es 100% carga manual', () => {
  const auth = req => req.set('Authorization', `Bearer ${adminToken}`);
  const crearTarjeta = body => auth(request(app).post('/api/registro/tarjetas')).send(body);
  const crearVentaIva = body => auth(request(app).post('/api/iva/ventas')).send(body);
  const mesDe = (body, mes) => (body.meses || []).find(m => m.mes === mes);

  it('las cargas manuales del mes se suman entre sí', async () => {
    await crearVentaIva({ fecha: '2026-07-05', total: 90000, concepto: 'iva debito fiscal 21%' });
    await crearVentaIva({ fecha: '2026-07-20', total: 10000, concepto: 'ajuste' });

    const { body } = await auth(request(app).get('/api/iva/resumen'));
    const julio = mesDe(body, '2026-07');
    expect(julio.ventas).toBe(100000);
    expect(julio.ventas_items).toBe(2);
    // Sin compras ese mes, la diferencia es la venta completa.
    expect(julio.diferencia).toBe(100000);
  });

  it('las tarjetas del mes no anulan ni alteran la carga manual', async () => {
    await crearTarjeta({ tipo: 'qr', fecha: '2026-07-03', monto: 150000 });
    await crearVentaIva({ fecha: '2026-07-05', total: 90000, concepto: 'iva debito fiscal 21%' });

    const { body } = await auth(request(app).get('/api/iva/resumen'));
    const julio = mesDe(body, '2026-07');
    expect(julio.ventas).toBe(90000);
    expect(julio.ventas_items).toBe(1);
  });

  it('un mes con tarjetas pero sin carga manual no aparece en el cruce', async () => {
    await crearTarjeta({ tipo: 'qr', fecha: '2026-08-03', monto: 150000 });

    const { body } = await auth(request(app).get('/api/iva/resumen'));
    expect(mesDe(body, '2026-08')).toBeUndefined();
  });
});
