const express = require('express');
const router = express.Router();
const db = require('../db');
const XLSX = require('xlsx');
const { asyncHandler } = require('../middleware/errorHandler');
const requireAdmin = require('../middleware/requireAdmin');
const { audit } = require('../middleware/audit');
const subirArchivo = require('../middleware/subirArchivo');
const { hoyLocal } = require('../utils/tz');
const { unaImportacion } = require('../utils/turnos');

// Límite de 10 MB: el archivo se procesa en memoria (antes no había tope).
const recibirArchivo = subirArchivo(10);

router.get(
  '/vencimientos/proximos',
  asyncHandler(async (req, res) => {
    const dias = Number(req.query.dias) || 30;
    // tipo: 'factura' (default, boletas a pagar) | 'deuda' (deudas a cobrar).
    const tipo = req.query.tipo === 'deuda' ? 'deuda' : 'factura';
    res.json(await db.getVencimientos(dias, tipo));
  })
);

router.get(
  '/search',
  asyncHandler(async (req, res) => {
    const { q, limit } = req.query;
    if (!q || String(q).trim().length < 2) return res.json([]);
    res.json(await db.searchMovimientos(q, limit));
  })
);

const ES_FECHA_ISO = /^\d{4}-\d{2}-\d{2}$/;

// Período mostrado: { anio, mes } (un mes) o { desde, hasta } (rango libre; los
// dos extremos son opcionales). Sin ninguno de los dos devuelve el histórico.
router.get(
  '/:subrubroId',
  asyncHandler(async (req, res) => {
    const { anio, mes, desde, hasta } = req.query;
    for (const [k, v] of Object.entries({ desde, hasta })) {
      if (v && !ES_FECHA_ISO.test(v)) {
        const e = new Error(`Parámetro "${k}" inválido: se espera una fecha YYYY-MM-DD`);
        e.statusCode = 400;
        throw e;
      }
    }
    // Punto de partida del total corrido: lo acumulado antes del período mostrado.
    const corte = anio && mes ? `${anio}-${String(mes).padStart(2, '0')}-01` : desde || null;

    const [movs, sub, saldo_total] = await Promise.all([
      db.getMovimientos(req.params.subrubroId, { anio, mes, desde, hasta }),
      db.getSubrubro(req.params.subrubroId),
      db.getSaldoTotal(req.params.subrubroId),
    ]);
    const saldo_anterior = corte ? await db.getSaldoAnterior(req.params.subrubroId, corte) : (sub?.monto_base ?? 0);
    res.json({ movimientos: movs, monto_base: sub?.monto_base ?? 0, saldo_total, saldo_anterior });
  })
);

router.post(
  '/:subrubroId',
  requireAdmin,
  audit('movimiento'),
  asyncHandler(async (req, res) => {
    res.json(await db.createMovimiento(req.params.subrubroId, req.body));
  })
);

router.post(
  '/:subrubroId/pago-vinculado',
  requireAdmin,
  audit('movimiento_pago_vinculado'),
  asyncHandler(async (req, res) => {
    res.json(await db.crearPagoVinculado(req.params.subrubroId, req.body));
  })
);

router.put(
  '/:id',
  requireAdmin,
  audit('movimiento'),
  asyncHandler(async (req, res) => {
    res.json(await db.updateMovimiento(req.params.id, req.body));
  })
);

router.put(
  '/:id/pago-vinculado',
  requireAdmin,
  audit('movimiento_pago_vinculado'),
  asyncHandler(async (req, res) => {
    res.json(await db.actualizarPagoVinculado(req.params.id, req.body));
  })
);

router.delete(
  '/:id',
  requireAdmin,
  audit('movimiento'),
  asyncHandler(async (req, res) => {
    await db.deleteMovimiento(req.params.id);
    res.json({ ok: true });
  })
);

router.delete(
  '/:subrubroId/movimientos',
  requireAdmin,
  audit('movimientos_bulk'),
  asyncHandler(async (req, res) => {
    res.json(await db.clearMovimientos(req.params.subrubroId));
  })
);

router.get('/export/:subrubroId', async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    const sub = await db.getSubrubro(req.params.subrubroId);
    if (!sub) return res.status(404).json({ error: 'No encontrado' });
    const rubro = await db.getRubro(sub.rubro_id);
    const campos = rubro ? await db.getCampos(rubro._id) : [];
    const camposSuma = new Set(campos.filter(c => c.tipo === 'suma').map(c => c.nombre));
    const camposResta = new Set(campos.filter(c => c.tipo === 'resta').map(c => c.nombre));

    const todosMovs = await db.getMovimientos(req.params.subrubroId);

    // Saldo acumulado hasta el día anterior a "desde" (punto de partida del running total)
    let saldoInicial = sub.monto_base || 0;
    if (desde) {
      for (const m of todosMovs) {
        if (!m.fecha || m.fecha >= desde) continue;
        saldoInicial += (m.monto || 0) - (m.pago || 0);
        for (const [k, v] of Object.entries(m.campos_extra || {})) {
          const n = Number(v);
          if (!isNaN(n) && n !== 0) {
            if (camposSuma.has(k)) saldoInicial += n;
            if (camposResta.has(k)) saldoInicial -= n;
          }
        }
      }
    }

    const movs = todosMovs.filter(m => {
      if (!m.fecha) return !desde && !hasta;
      if (desde && m.fecha < desde) return false;
      if (hasta && m.fecha > hasta) return false;
      return true;
    });

    const wb = XLSX.utils.book_new();
    const porMes = {};
    for (const m of movs) {
      const key = m.fecha ? m.fecha.substring(0, 7) : 'Sin fecha';
      if (!porMes[key]) porMes[key] = [];
      porMes[key].push(m);
    }

    let saldoAcum = saldoInicial;
    for (const [mes, movsMes] of Object.entries(porMes).sort()) {
      const rows = movsMes.map(m => {
        const extra = m.campos_extra || {};
        let extraEfecto = 0;
        for (const [k, v] of Object.entries(extra)) {
          const n = Number(v);
          if (!isNaN(n) && n !== 0) {
            if (camposSuma.has(k)) extraEfecto += n;
            if (camposResta.has(k)) extraEfecto -= n;
          }
        }
        saldoAcum += (m.monto || 0) - (m.pago || 0) + extraEfecto;
        const tipoLabel = { factura: 'Factura', pago: 'Pago', nota_credito: 'Nota de Crédito', ajuste: 'Ajuste' }[m.tipo] || m.tipo;
        const row = {
          Fecha: m.fecha || '',
          Tipo: tipoLabel,
          Monto: m.monto || '',
          Pago: m.pago || '',
          Estado: m.tipo === 'factura' ? (m.pagado ? 'Pagada' : 'Pendiente') : '',
          Concepto: m.concepto || '',
          Total: saldoAcum,
        };
        for (const c of campos) row[c.nombre] = extra[c.nombre] ?? '';
        if (m.fecha_vencimiento) row['Vencimiento'] = m.fecha_vencimiento;
        return row;
      });
      const ws = XLSX.utils.json_to_sheet(rows);
      XLSX.utils.book_append_sheet(wb, ws, mes.substring(0, 31));
    }

    if (wb.SheetNames.length === 0) {
      const headers = ['Fecha', 'Tipo', 'Monto', 'Pago', 'Estado', 'Concepto', 'Total', ...campos.map(c => c.nombre)];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers]), 'Sin movimientos');
    }

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="${sub.nombre}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function importarMovimientos(req, res) {
  try {
    const rubroId = Number(req.params.rubroId);
    const mapping = JSON.parse(req.body.mapping || '{}');
    const mode = req.body.mode || 'skip_duplicates';
    const sheetsFilter = req.body.sheets ? new Set(JSON.parse(req.body.sheets)) : null;
    const skipRows = Number(req.body.skipRows) || 0;
    const fechaDesde = req.body.fechaDesde || null;
    const fechaHasta = req.body.fechaHasta || null;
    const documento = req.body.documento === 'remito' ? 'remito' : 'factura';

    const roleCols = {};
    const montoCols = [];
    const campoCols = [];

    for (const [col, role] of Object.entries(mapping)) {
      const nc = col.toLowerCase().trim();
      if (!nc || !role || role === 'ignore') continue;
      if (role === 'monto') {
        if (!montoCols.includes(nc)) montoCols.push(nc);
      } else if (role.startsWith('campo:')) campoCols.push({ colName: nc, campoNombre: role.replace('campo:', '') });
      else {
        if (!roleCols[role]) roleCols[role] = [];
        if (!roleCols[role].includes(nc)) roleCols[role].push(nc);
      }
    }

    const pickCol = (row, cols) => {
      for (const c of cols || []) {
        if (row[c] !== undefined && row[c] !== null) return row[c];
      }
      return null;
    };

    const fechaHoy = hoyLocal();
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const results = { sheets: [], totalCreated: 0, totalSkipped: 0 };
    const allMovsToInsert = [];
    const subrubroIdsAfectados = new Set();

    for (const sheetName of workbook.SheetNames.filter(n => !sheetsFilter || sheetsFilter.has(n))) {
      const sheet = expandirCeldasFusionadas(workbook.Sheets[sheetName]);
      const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true });
      const headerIdx = detectarFilaEncabezado(matrix, skipRows);
      const rawRows = XLSX.utils
        .sheet_to_json(sheet, { defval: null, range: headerIdx })
        .map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase().trim(), v])));
      // Columnas efectivas POR HOJA: usa el mapeo global y, si la hoja no tiene esas
      // columnas, autodetecta fecha/monto/pago/vto desde sus propios encabezados.
      // Evita que hojas con otra estructura entren con 0 filas.
      const sheetCols = rawRows.length ? Object.keys(rawRows[0]) : [];
      const effFecha = colsParaRol(roleCols.fecha, sheetCols, 'fecha');
      const effVenc = colsParaRol(roleCols.fecha_vencimiento, sheetCols, 'fecha_vencimiento');
      const effPago = colsParaRol(roleCols.pago, sheetCols, 'pago');
      const effMonto = colsParaRol(montoCols, sheetCols, 'monto');
      const rows = inferirAniosSheet(rawRows, effFecha);

      if (rows.length === 0) {
        results.sheets.push({ name: sheetName, created: 0, skipped: 0, duplicates: 0 });
        continue;
      }

      const subrubro = await db.findOrCreateSubrubroForImport(rubroId, sheetName);

      // Una hoja que coincide con un subrubro Sumatoria no se importa: no tiene
      // facturas ni pagos, y el modo "reemplazar" vaciaría sus cargas.
      if (subrubro.tipo_subrubro === 'sumatoria') {
        results.sheets.push({ name: sheetName, created: 0, skipped: rows.length, duplicates: 0, aviso: 'Subrubro de tipo Sumatoria: no admite importación' });
        continue;
      }

      if (mode === 'replace') {
        await db.clearMovimientos(subrubro._id);
      }

      const { nros: nrosExistentes, fechaMontos: fechaMontoExistentes, pagosFechaMonto: pagosExistentes } = await db.getMovsForDedup(subrubro._id);

      // Resolver fechas: fill-forward + corrección de picos atípicos
      const fechasBase = rows.map(r => parseDate(pickCol(r, effFecha)) ?? null);
      let last = null;
      for (let i = 0; i < fechasBase.length; i++) {
        if (fechasBase[i]) last = fechasBase[i];
        else if (last) fechasBase[i] = last;
      }
      const fechasResueltas = corregirPicos(fechasBase);

      let created = 0,
        skipped = 0,
        duplicates = 0;

      for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
        const row = rows[rowIdx];
        let fecha = fechasResueltas[rowIdx];
        const fecha_vencimiento = parseDate(pickCol(row, effVenc));
        const pago = parseMonto(pickCol(row, effPago)) || 0;

        // Un importe negativo en la columna de montos es una nota de crédito: antes
        // se tomaba el valor absoluto y entraba como una factura más.
        const montos = effMonto.map(col => ({ col, monto: parseMontoConSigno(row[col]) })).filter(({ monto }) => monto !== null && monto !== 0);

        const campos_extra = {};
        for (const { colName, campoNombre } of campoCols) {
          const v = row[colName];
          if (v !== null && v !== undefined && v !== '') campos_extra[campoNombre] = toStr(v) || v;
        }

        if (montos.length === 0 && pago === 0) {
          skipped++;
          continue;
        }

        // Fecha futura → corregir restando años hasta que no sea futura
        if (fecha && fecha > fechaHoy) {
          const [y, m, d] = fecha.split('-');
          let yr = parseInt(y);
          while (yr > 1900 && `${yr}-${m}-${d}` > fechaHoy) yr--;
          fecha = `${yr}-${m}-${d}`;
        }

        // Filtro de rango de fechas
        if (fecha) {
          if (fechaDesde && fecha < fechaDesde) {
            skipped++;
            continue;
          }
          if (fechaHasta && fecha > fechaHasta) {
            skipped++;
            continue;
          }
        } else if (fechaDesde || fechaHasta) {
          // Sin fecha y hay filtro activo → omitir
          skipped++;
          continue;
        }

        const nroFactura = extraerNroFactura(campos_extra);
        if (montos.length > 0) {
          for (const { monto } of montos) {
            if (monto < 0) {
              // Nota de crédito: se imputa como cualquier NC no vinculada (FIFO).
              const nc = Math.abs(monto);
              if (mode === 'skip_duplicates' && fecha && pagosExistentes.has(`${fecha}|${nc}`)) {
                duplicates++;
                continue;
              }
              allMovsToInsert.push({
                subrubro_id: subrubro._id,
                monto: 0,
                pago: nc,
                fecha,
                fecha_vencimiento: null,
                campos_extra,
                tipo: 'nota_credito',
                documento: null,
                facturas_vinculadas_ids: [],
                pagado: false,
                concepto: '',
                _ajuste_pago_id: null,
              });
              if (fecha) pagosExistentes.add(`${fecha}|${nc}`);
              created++;
              continue;
            }
            if (mode === 'skip_duplicates') {
              const isDup = nroFactura ? nrosExistentes.has(nroFactura) : fecha ? fechaMontoExistentes.has(`${fecha}|${monto}`) : false;
              if (isDup) {
                duplicates++;
                continue;
              }
            }
            // Sin columna de vencimiento, se calcula con la regla del subrubro, igual
            // que en el alta manual (antes quedaba sin vencimiento y no llegaba a Caja).
            const venc = fecha_vencimiento || (fecha ? db.calcularVencimientoSub(fecha, subrubro) : null) || null;
            allMovsToInsert.push({
              subrubro_id: subrubro._id,
              monto,
              pago: 0,
              fecha,
              fecha_vencimiento: venc,
              campos_extra,
              tipo: 'factura',
              documento,
              facturas_vinculadas_ids: [],
              pagado: false,
              concepto: '',
              _ajuste_pago_id: null,
            });
            if (nroFactura) nrosExistentes.add(nroFactura);
            else if (fecha) fechaMontoExistentes.add(`${fecha}|${monto}`);
            created++;
          }
        }

        if (pago > 0) {
          const dupPago = mode === 'skip_duplicates' && fecha && pagosExistentes.has(`${fecha}|${pago}`);
          if (dupPago) {
            duplicates++;
          } else {
            allMovsToInsert.push({
              subrubro_id: subrubro._id,
              monto: 0,
              pago,
              fecha,
              fecha_vencimiento: fecha_vencimiento || null,
              campos_extra: {},
              tipo: 'pago',
              facturas_vinculadas_ids: [],
              pagado: false,
              concepto: '',
              _ajuste_pago_id: null,
            });
            if (fecha) pagosExistentes.add(`${fecha}|${pago}`);
            created++;
          }
        }
      }

      subrubroIdsAfectados.add(subrubro._id);
      results.sheets.push({ name: sheetName, created, skipped, duplicates });
      results.totalCreated += created;
      results.totalSkipped += duplicates;
    }

    await db.bulkInsertMovimientos(allMovsToInsert);
    await db.recalcularPagosMultiple([...subrubroIdsAfectados]);

    res.json(results);
  } catch (e) {
    console.error('Import error:', e);
    res.status(400).json({ error: e.message });
  }
}
router.post('/import/:rubroId', requireAdmin, recibirArchivo, audit('movimientos_import'), unaImportacion('movimientos', importarMovimientos));

function expandirCeldasFusionadas(sheet) {
  const merges = sheet['!merges'] || [];
  for (const merge of merges) {
    const origen = XLSX.utils.encode_cell(merge.s);
    const valorOrigen = sheet[origen];
    if (!valorOrigen) continue;
    for (let r = merge.s.r; r <= merge.e.r; r++) {
      for (let c = merge.s.c; c <= merge.e.c; c++) {
        const celda = XLSX.utils.encode_cell({ r, c });
        if (!sheet[celda]) sheet[celda] = { ...valorOrigen };
      }
    }
  }
  return sheet;
}

function toStr(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s || null;
}

// Palabras que delatan la fila de encabezado real (en hojas con fila de título arriba)
const HEADER_TOKENS = [
  'fecha',
  'importe',
  'monto',
  'debe',
  'haber',
  'pago',
  'abono',
  'cobrado',
  'pagado',
  'factura',
  'comprobante',
  'saldo',
  'total',
  'vencimiento',
  'venc',
  'vto',
  'concepto',
  'descripcion',
  'detalle',
];

function puntuarFilaEncabezado(fila) {
  let score = 0;
  for (const v of fila || []) {
    if (v == null) continue;
    const s = String(v).toLowerCase().trim();
    if (!s) continue;
    if (HEADER_TOKENS.some(t => s === t || s.includes(t))) score++;
  }
  return score;
}

// Detecta la fila de encabezado de una hoja escaneando desde `desde`.
// `matrix` = sheet_to_json con header:1. Devuelve el índice (0-based) con más
// coincidencias de columnas conocidas; si ninguna supera el umbral, usa `desde`.
function detectarFilaEncabezado(matrix, desde = 0, maxScan = 15) {
  let mejorIdx = desde,
    mejorScore = -1;
  const fin = Math.min(matrix.length, desde + maxScan);
  for (let i = desde; i < fin; i++) {
    const score = puntuarFilaEncabezado(matrix[i]);
    if (score > mejorScore) {
      mejorScore = score;
      mejorIdx = i;
    }
  }
  return mejorScore >= 2 ? mejorIdx : desde;
}

// Alias de columnas por rol (espejo del frontend) para autodetección por hoja.
const ROLE_ALIASES = {
  fecha: ['fecha', 'date', 'fecha pago', 'fecha factura'],
  monto: ['monto', 'importe', 'debe', 'amount', 'valor', 'precio'],
  pago: ['pago', 'abono', 'pagado', 'payment', 'haber', 'cobrado'],
  fecha_vencimiento: ['vencimiento', 'venc', 'vto', 'expira', 'fecha venc'],
};

function detectRoleCol(sheetCols, role) {
  const aliases = ROLE_ALIASES[role] || [];
  for (const col of sheetCols) {
    if (aliases.some(a => col.includes(a))) return col;
  }
  return null;
}

// Columnas del mapeo global presentes en esta hoja; si no hay ninguna, autodetecta
// una desde los encabezados propios de la hoja. Así cada hoja se importa aunque
// use nombres de columna distintos al resto del archivo.
function colsParaRol(mappedCols, sheetCols, role) {
  const present = (mappedCols || []).filter(c => sheetCols.includes(c));
  if (present.length) return present;
  const det = detectRoleCol(sheetCols, role);
  return det ? [det] : [];
}

// Extrae un N° de factura/comprobante de campos_extra sin importar el nombre real
// de la columna mapeada ("Facturas", "Comprobante", "Nº", etc.).
function extraerNroFactura(campos_extra) {
  if (!campos_extra) return null;
  for (const [k, v] of Object.entries(campos_extra)) {
    if (/factura|comprobante|nro|n°|numero|número/i.test(k) && v != null && String(v).trim() !== '') {
      return String(v).trim();
    }
  }
  return null;
}

function parseDate(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val.toISOString().split('T')[0];
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.substring(0, 10);
  // DD/MM/AAAA o DD-MM-AAAA
  const m4 = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m4) return `${m4[3]}-${m4[2].padStart(2, '0')}-${m4[1].padStart(2, '0')}`;
  // DD/MM/AA o DD-MM-AA (año 2 dígitos)
  const m2 = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2})$/);
  if (m2) return `${2000 + parseInt(m2[3])}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
  // DD-MON-AAAA o DD-MON-AA  (ej: "15-mar-25", "5/abr/2025")
  const mMon = str.match(/^(\d{1,2})[-/\s]([a-záéíóúA-ZÁÉÍÓÚ]+)[-/\s](\d{2,4})$/);
  if (mMon) {
    const month = MESES_ES[mMon[2].toLowerCase().substring(0, 3)];
    if (month) {
      const yr = parseInt(mMon[3]);
      return `${yr < 100 ? 2000 + yr : yr}-${String(month).padStart(2, '0')}-${mMon[1].padStart(2, '0')}`;
    }
  }
  return null;
}

const MESES_ES = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, oct: 10, nov: 11, dic: 12, jan: 1, apr: 4, aug: 8, dec: 12 };

function parsePartialDate(val) {
  if (!val || val instanceof Date) return null;
  const s = String(val).trim().toLowerCase();
  // Primero intentar parseDate: si tiene año completo, no es fecha parcial
  if (parseDate(val)) return null;
  // DD-MON sin año: "15-mar", "5/abr"
  const m1 = s.match(/^(\d{1,2})[-/\s]([a-záéíóú]+)\s*$/);
  if (m1) {
    const month = MESES_ES[m1[2].substring(0, 3)];
    if (month) return { day: parseInt(m1[1]), month };
  }
  // DD/MM sin año: "15/03" o "15-03"
  const m2 = s.match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (m2) return { day: parseInt(m2[1]), month: parseInt(m2[2]) };
  return null;
}

function inferirAniosSheet(rows, dateCols) {
  const candidates = Array.isArray(dateCols) ? dateCols : dateCols ? [dateCols] : [];
  let dateCol = null,
    parciales = null;
  for (const col of candidates) {
    const p = rows.map(r => parsePartialDate(r[col]));
    if (!p.every(x => x === null)) {
      dateCol = col;
      parciales = p;
      break;
    }
  }
  if (!dateCol) return rows;

  const aniosAsignados = new Array(rows.length).fill(null);
  const anioActual = Number(hoyLocal().slice(0, 4));
  let ultimoIdx = -1;
  for (let i = parciales.length - 1; i >= 0; i--) {
    if (parciales[i]) {
      ultimoIdx = i;
      break;
    }
  }
  if (ultimoIdx === -1) return rows;

  let anio = anioActual;
  // Si asignar el año actual al último registro generaría una fecha futura, retroceder un año
  const ultimoParcial = parciales[ultimoIdx];
  if (ultimoParcial) {
    const tentativa = `${anio}-${String(ultimoParcial.month).padStart(2, '0')}-${String(ultimoParcial.day).padStart(2, '0')}`;
    if (tentativa > hoyLocal()) anio--;
  }
  aniosAsignados[ultimoIdx] = anio;
  for (let i = ultimoIdx - 1; i >= 0; i--) {
    if (!parciales[i]) {
      aniosAsignados[i] = anio;
      continue;
    }
    let mesSiguiente = null;
    for (let j = i + 1; j <= ultimoIdx; j++) {
      if (parciales[j]) {
        mesSiguiente = parciales[j].month;
        break;
      }
    }
    if (mesSiguiente !== null && parciales[i].month > mesSiguiente) anio--;
    aniosAsignados[i] = anio;
  }

  return rows.map((row, i) => {
    const p = parciales[i];
    if (!p) return row;
    const y = aniosAsignados[i] ?? anioActual;
    return { ...row, [dateCol]: `${y}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}` };
  });
}

// Detecta fechas que "saltan adelante" más de 60 días y luego retroceden (pico atípico)
// Ej: (2025-03, 2025-04, 2026-12, 2025-05) → anula 2026-12
function corregirPicos(fechas) {
  const res = [...fechas];
  for (let i = 0; i < res.length; i++) {
    if (!res[i]) continue;
    let prev = null,
      next = null;
    for (let j = i - 1; j >= 0; j--) {
      if (res[j]) {
        prev = res[j];
        break;
      }
    }
    for (let j = i + 1; j < res.length; j++) {
      if (res[j]) {
        next = res[j];
        break;
      }
    }
    if (!prev || !next) continue;
    const diasDesdePrev = (new Date(res[i]) - new Date(prev)) / 86400000;
    if (diasDesdePrev > 60 && res[i] > next) res[i] = null;
  }
  return res;
}

// Importe con signo, en formato de número de Excel o texto es-AR ("$ 1.234,56",
// "-500", "(500)" contable). null si no es un número.
function parseMontoConSigno(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  let str = String(val).replace(/[$\s]/g, '');
  let signo = 1;
  if (/^\(.*\)$/.test(str)) {
    signo = -1;
    str = str.slice(1, -1);
  }
  const n = parseFloat(str.replace(/\./g, '').replace(',', '.'));
  return isNaN(n) ? null : signo * n;
}

// Importe en valor absoluto (columna de pagos: el signo no cambia el sentido).
function parseMonto(val) {
  const n = parseMontoConSigno(val);
  return n === null ? null : Math.abs(n);
}

module.exports = router;
