const {
  Counter,
  Local,
  Rubro,
  Subrubro,
  Movimiento,
  Campo,
  Categoria,
  ImportConfig,
  AppConfig,
  CajaMovimiento,
  CajaDescarte,
  CajaConfig,
  Producto,
  Recordatorio,
  ConceptoSumatoria,
  MovimientoSumatoria,
  Banco,
  MovimientoBanco,
} = require('./models');
const logger = require('./logger');
const { hoyLocal, esFechaValida, sumarDias: sumarDiasISO } = require('./utils/tz');

// Error de datos de entrada: el errorHandler lo responde como 400 con el mensaje.
// Antes estas validaciones tiraban un Error común y salían como 500.
function errorValidacion(mensaje) {
  const e = new Error(mensaje);
  e.statusCode = 400;
  return e;
}

function errorNoEncontrado(mensaje) {
  const e = new Error(mensaje);
  e.statusCode = 404;
  return e;
}

const TIPOS_MOVIMIENTO = ['factura', 'pago', 'nota_credito'];

// Validaciones comunes de un movimiento en el borde (alta y edición).
function validarMovimiento({ tipo, fecha, fecha_vencimiento, monto, pago }) {
  if (tipo != null && tipo !== '' && !TIPOS_MOVIMIENTO.includes(tipo)) {
    throw errorValidacion(`Tipo de movimiento inválido: ${tipo}`);
  }
  if (fecha != null && fecha !== '' && !esFechaValida(fecha)) throw errorValidacion(`Fecha inválida: ${fecha}`);
  if (fecha_vencimiento != null && fecha_vencimiento !== '' && !esFechaValida(fecha_vencimiento)) {
    throw errorValidacion(`Fecha de vencimiento inválida: ${fecha_vencimiento}`);
  }
  for (const [nombre, v] of [
    ['monto', monto],
    ['pago', pago],
  ]) {
    if (v == null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n)) throw errorValidacion(`El ${nombre} debe ser un número`);
    if (n < 0) throw errorValidacion(`El ${nombre} no puede ser negativo`);
  }
}

// Busca un movimiento ya creado con esta idempotency_key. Se usa como guarda de
// duplicados: si la misma alta se reintenta (doble clic, reenvío de red, doble
// disparo de efectos en React), devolvemos el existente en lugar de crear otro.
async function findMovByIdemKey(key) {
  if (!key) return null;
  return Movimiento.findOne({ idempotency_key: String(key) }).lean();
}

function now() {
  return new Date().toLocaleString('sv').replace('T', ' ');
}

// Día de hoy en la zona del negocio (Argentina), no en UTC: entre las 21 y las 24
// el UTC ya es el día siguiente.
function hoy() {
  return hoyLocal();
}

// Mes anterior a `mes` (YYYY-MM) → YYYY-MM.
function prevMes(mes) {
  const [a, m] = mes.split('-').map(Number);
  const d = new Date(a, m - 2, 1); // m-2: mes es 1-based, JS 0-based, y -1 al anterior
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// Extrae un número de factura/comprobante de los campos_extra, sin importar cómo
// se haya llamado la columna mapeada ("Facturas", "Comprobante", "Nº", etc.).
function extraerNroFactura(campos_extra) {
  if (!campos_extra) return null;
  for (const [k, v] of Object.entries(campos_extra)) {
    if (/factura|comprobante|nro|n°|numero|número/i.test(k) && v != null && String(v).trim() !== '') {
      return String(v).trim();
    }
  }
  return null;
}

function validarFecha(fecha) {
  if (fecha && fecha > hoy()) throw errorValidacion(`La fecha ${fecha} no puede ser posterior a hoy`);
}

// Normaliza el método de pago a 'efectivo' | 'transferencia' | null.
function normalizarMetodoPago(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim().toLowerCase();
  if (s === 'efectivo' || s === 'transferencia') return s;
  throw errorValidacion(`metodo_pago inválido: ${v}`);
}

// Dada una fecha 'YYYY-MM-DD' y un plazo en días (N), devuelve la fecha + N días.
// El campo `dia_vencimiento` del subrubro representa la cantidad de días que
// transcurren desde la fecha de la factura hasta su vencimiento.
function calcularProximoVencimiento(fechaStr, dias) {
  const d = Number(dias);
  if (!d) return null;
  const date = new Date(fechaStr + 'T00:00:00');
  date.setDate(date.getDate() + d);
  return date.toISOString().split('T')[0];
}

// Dada una fecha 'YYYY-MM-DD' y un día de la semana objetivo (0=domingo … 6=sábado),
// devuelve la fecha del PRÓXIMO día de la semana indicado. Si la emisión cae justo en
// ese día, salta a la semana siguiente (nunca el mismo día de emisión).
function calcularProximoDiaSemana(fechaStr, diaSemana) {
  const target = Number(diaSemana);
  if (!Number.isInteger(target) || target < 0 || target > 6) return null;
  const date = new Date(fechaStr + 'T00:00:00');
  const actual = date.getDay();
  const diff = ((target - actual + 6) % 7) + 1; // siempre 1..7 → nunca el mismo día
  date.setDate(date.getDate() + diff);
  return date.toISOString().split('T')[0];
}

// Dada una fecha 'YYYY-MM-DD' y un día del mes objetivo (1..31), devuelve la fecha
// de vencimiento en ese día fijo del mes:
//   • si el día todavía no pasó en el mes de emisión (día objetivo >= día de emisión)
//     → vence ese día del mes de emisión (incluye el mismo día de emisión);
//   • si ya pasó (día objetivo < día de emisión) → vence ese día del mes siguiente.
// Si el mes destino no tiene ese día (p. ej. 31 en un mes de 30, o 30/31 en febrero),
// se ajusta al ÚLTIMO día de ese mes (28/29-feb, 30-abr, etc.).
function calcularProximoDiaMes(fechaStr, diaMes) {
  const target = Number(diaMes);
  if (!Number.isInteger(target) || target < 1 || target > 31) return null;
  const date = new Date(fechaStr + 'T00:00:00');
  const emisionDia = date.getDate();
  let anio = date.getFullYear();
  let mes = date.getMonth(); // 0-based
  // Si el día objetivo ya pasó este mes, saltar al mes siguiente.
  if (target < emisionDia) {
    mes += 1;
    if (mes > 11) {
      mes = 0;
      anio += 1;
    }
  }
  // Último día del mes destino: día 0 del mes siguiente.
  const ultimoDia = new Date(anio, mes + 1, 0).getDate();
  const dia = Math.min(target, ultimoDia);
  return `${anio}-${String(mes + 1).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

// Calcula el vencimiento de una factura según el modo configurado en el subrubro.
// 'dia_semana' usa `dia_semana_vencimiento`; 'dia_mes' usa `dia_mes_vencimiento`;
// cualquier otro valor (incluyendo el default/legacy 'dias' o ausente) usa
// `dia_vencimiento` (N días desde la emisión).
function calcularVencimientoSub(fechaStr, sub) {
  if (!fechaStr || !sub) return null;
  if (sub.modo_vencimiento === 'dia_semana') {
    if (sub.dia_semana_vencimiento == null) return null;
    return calcularProximoDiaSemana(fechaStr, sub.dia_semana_vencimiento);
  }
  if (sub.modo_vencimiento === 'dia_mes') {
    if (sub.dia_mes_vencimiento == null) return null;
    return calcularProximoDiaMes(fechaStr, sub.dia_mes_vencimiento);
  }
  if (!sub.dia_vencimiento) return null;
  return calcularProximoVencimiento(fechaStr, sub.dia_vencimiento);
}

// Recalcula fecha_vencimiento de TODAS las facturas pendientes (impagas, con fecha)
// de un subrubro según su config de vencimiento actual. Se usa al cambiar la config
// del subrubro para que las facturas ya cargadas reflejen la regla nueva.
// Devuelve la cantidad de facturas modificadas.
async function recomputarVencimientosSubrubro(subId) {
  const iid = Number(subId);
  const sub = await Subrubro.findById(iid).lean();
  if (!sub) return 0;
  const facturas = await Movimiento.find(
    { subrubro_id: iid, tipo: 'factura', pagado: { $ne: true }, fecha: { $nin: [null, ''] } },
    { _id: 1, fecha: 1, fecha_vencimiento: 1 }
  ).lean();

  const ops = [];
  for (const m of facturas) {
    const venc = calcularVencimientoSub(m.fecha, sub) || null;
    if ((m.fecha_vencimiento || null) === venc) continue;
    ops.push({ updateOne: { filter: { _id: m._id }, update: { $set: { fecha_vencimiento: venc } } } });
  }
  if (ops.length) await Movimiento.bulkWrite(ops, { ordered: false });
  return ops.length;
}

const withId = doc => (doc ? { ...doc, id: doc._id } : doc);
const withIds = arr => arr.map(withId);

// Texto del usuario usado dentro de una expresión regular: se escapa. Sin esto,
// "Frutas (A)" no coincidía consigo mismo, "*" rompía con 500 y un patrón como
// "(a+)+$" en la búsqueda forzaba backtracking sobre toda la colección.
const escaparRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const r2 = n => Math.round((n || 0) * 100) / 100;

// Calcula el SALDO pendiente de cada factura del subrubro a partir de la lista
// completa de movimientos, y además la TRAZA de cómo se llegó a ese saldo: qué
// pago/NC imputó cuánto sobre cada factura. Al monto original le resta, en este
// orden:
//   1) pagos / notas de crédito VINCULADOS explícitamente a esa factura, y
//   2) pagos "libres" (sin vinculación) aplicados FIFO por antigüedad.
// Una NC o un pago parcial dejan la factura con saldo > 0 (sigue pendiente por el
// resto); si lo aplicado cubre el total, el saldo queda en 0 (factura saldada).
// No modifica el monto original.
//
// Devuelve:
//   saldos     — Map facturaId → saldo pendiente (>= 0)
//   porFactura — Map facturaId → [{ mov_id, monto, tipo, explicito }]  (quién la pagó)
//   porPago    — Map pagoId    → { aplicado: [{ mov_id, monto, explicito }], sin_aplicar }
//
// `explicito` distingue la vinculación manual (paso 1) de la imputación
// automática FIFO (paso 2). Contablemente pesan igual, pero solo la primera fue
// una decisión del usuario: la UI las muestra distinto y `sin_aplicar` deja ver
// el crédito que quedó a favor sin cubrir ninguna factura.
function computeAplicaciones(movs) {
  const ordenadas = [...movs].sort((a, b) => {
    if (!a.fecha && !b.fecha) return a._id - b._id;
    if (!a.fecha) return 1;
    if (!b.fecha) return -1;
    return a.fecha.localeCompare(b.fecha) || a._id - b._id;
  });

  const saldos = new Map();
  for (const m of ordenadas) {
    if (m.tipo === 'factura') saldos.set(m._id, r2(m.monto));
  }

  // Los ajustes quedan afuera a propósito: mueven el saldo del subrubro pero no
  // se imputan contra una factura puntual (mismo criterio que la versión previa).
  const pagos = ordenadas.filter(m => m.tipo === 'pago' || m.tipo === 'nota_credito');
  const porFactura = new Map();
  const porPago = new Map(pagos.map(p => [p._id, { aplicado: [], sin_aplicar: r2(p.pago) }]));

  // Imputa `restante` del pago sobre las facturas que pasen `elegible`, en orden
  // de antigüedad, y anota la traza en los dos sentidos. Devuelve lo no imputado.
  const imputar = (pago, elegible) => {
    let restante = r2(pago.pago);
    for (const f of ordenadas) {
      if (restante <= 0) break;
      if (f.tipo !== 'factura' || !elegible(f)) continue;
      const s = saldos.get(f._id) || 0;
      if (s <= 0) continue;
      const aplicar = r2(Math.min(restante, s));
      saldos.set(f._id, r2(s - aplicar));
      restante = r2(restante - aplicar);
      if (!porFactura.has(f._id)) porFactura.set(f._id, []);
      const explicito = !!pago.facturas_vinculadas_ids?.length;
      // Viaja la fecha/método de la contraparte: el desglose de una factura debe
      // poder listar un pago aunque ese pago haya quedado fuera del período mostrado.
      porFactura.get(f._id).push({
        mov_id: pago._id,
        monto: aplicar,
        tipo: pago.tipo,
        explicito,
        fecha: pago.fecha || null,
        metodo_pago: pago.metodo_pago || null,
      });
      porPago.get(pago._id).aplicado.push({ mov_id: f._id, monto: aplicar, explicito, fecha: f.fecha || null });
    }
    porPago.get(pago._id).sin_aplicar = restante;
  };

  // 1) Pagos / NC vinculados a facturas puntuales (respeta la elección manual).
  for (const m of pagos) {
    if (!m.facturas_vinculadas_ids?.length) continue;
    const vinc = new Set(m.facturas_vinculadas_ids.map(Number));
    imputar(m, f => vinc.has(f._id));
  }

  // 2) Pagos libres (sin vinculación) → FIFO sobre las facturas con saldo.
  // Recorrerlos de a uno en vez de sumarlos en un pozo único da el mismo saldo
  // final (se llenan las mismas facturas, en el mismo orden, hasta agotar el
  // crédito) pero permite saber qué pago cubrió qué factura.
  for (const m of pagos) {
    if (m.facturas_vinculadas_ids?.length) continue;
    imputar(m, () => true);
  }

  return { saldos, porFactura, porPago };
}

// Atajo para los consumidores que solo necesitan el saldo por factura.
function computeSaldosFacturas(movs) {
  return computeAplicaciones(movs).saldos;
}

async function recalcularPagos(subrubroId) {
  const iid = Number(subrubroId);
  const movs = await Movimiento.find({ subrubro_id: iid }).lean();
  const saldo = computeSaldosFacturas(movs);

  // Una factura está saldada cuando su saldo llegó a 0 (con tolerancia de centavos).
  const bulkOps = [];
  for (const m of movs) {
    if (m.tipo !== 'factura') continue;
    bulkOps.push({
      updateOne: { filter: { _id: m._id }, update: { $set: { pagado: (saldo.get(m._id) || 0) <= 0.005 } } },
    });
  }
  if (bulkOps.length > 0) await Movimiento.bulkWrite(bulkOps);
  await syncPendientesCaja(movs, saldo);
}

// Todo pendiente de Caja vinculado a una boleta vale su SALDO real: se ajusta el
// monto, o se borra si la boleta quedó saldada. Corre en cada recálculo del subrubro
// (alta/edición/baja de pago, NC o boleta). Antes solo el auto-sync mantenía al día
// los pendientes, y únicamente los suyos: el de un remito, o el resto de un pago
// parcial de un remito, se quedaba con el monto viejo aunque desde el subrubro se
// pagara o se cargara una NC, y confirmarlo registraba un pago de más.
// Nunca toca un ítem confirmado (es un pago real) ni fecha, concepto o método.
async function syncPendientesCaja(movs, saldos) {
  const facIds = movs.filter(m => m.tipo === 'factura').map(m => m._id);
  if (!facIds.length) return;
  const pend = await CajaMovimiento.find({ movimiento_id: { $in: facIds }, confirmado: false }, { monto: 1, movimiento_id: 1 }).lean();
  const borrar = [];
  const ops = [];
  for (const p of pend) {
    const s = saldos.get(p.movimiento_id) ?? 0;
    if (s <= 0.005) borrar.push(p._id);
    else if (Math.abs((p.monto || 0) - s) > 0.005) {
      ops.push({ updateOne: { filter: { _id: p._id, confirmado: false }, update: { $set: { monto: s } } } });
    }
  }
  // `confirmado: false` en el filtro: si se confirmó entre la lectura y la escritura,
  // ya es un pago real y no se toca.
  if (borrar.length) await CajaMovimiento.deleteMany({ _id: { $in: borrar }, confirmado: false });
  if (ops.length) await CajaMovimiento.bulkWrite(ops, { ordered: false });
}

// Valida que una nota de crédito vinculada no supere el saldo pendiente de las
// facturas a las que se aplica. `saldos` es el Map fid → saldo contra el que la
// NC va a aplicarse (un pago sí puede exceder: el excedente queda como crédito
// libre FIFO; una NC no — el proveedor no emite crédito por más de lo adeudado).
function validarSaldoNC(saldos, idsNum, montoNC) {
  const saldoVinc = r2(idsNum.reduce((s, fid) => s + (saldos.get(fid) || 0), 0));
  if (r2(Number(montoNC) || 0) > saldoVinc + 0.005) {
    const e = new Error(`La nota de crédito supera el saldo pendiente de la factura vinculada ($${saldoVinc.toFixed(2)})`);
    e.statusCode = 400;
    throw e;
  }
}

// Detalle de aplicación por factura vinculada: saldo anterior → monto aplicado →
// saldo posterior. Viaja en la respuesta del alta/edición del pago/NC, por lo que
// el middleware de auditoría lo persiste en `Audit.diff.response.aplicaciones`.
function armarAplicaciones(idsNum, saldosAntes, movsPost) {
  const saldosDespues = computeSaldosFacturas(movsPost);
  return idsNum.map(fid => {
    const antes = r2(saldosAntes.get(fid) || 0);
    const despues = r2(saldosDespues.get(fid) || 0);
    const fact = movsPost.find(m => m._id === fid);
    return {
      factura_id: fid,
      monto_original: fact?.monto ?? null,
      saldo_anterior: antes,
      aplicado: r2(antes - despues),
      saldo_posterior: despues,
      saldada: despues <= 0.005,
    };
  });
}

// Borra el gasto de Caja del Día de un remito (enlazado por movimiento_id) y, si
// llegó a confirmarse en Caja, también el pago que esa confirmación generó en el
// subrubro. El índice único sobre movimiento_id garantiza que hay a lo sumo un ítem,
// así que basta filtrar por movimiento_id.
async function borrarCajaRemito(movId) {
  const items = await CajaMovimiento.find({ movimiento_id: Number(movId) }).lean();
  for (const it of items) {
    if (it.pago_mov_id) await Movimiento.deleteOne({ _id: Number(it.pago_mov_id) });
  }
  await CajaMovimiento.deleteMany({ movimiento_id: Number(movId) });
}

// Sincroniza el ítem de Caja del Día que representa un remito. Un remito se paga en
// efectivo, así que su factura genera automáticamente un gasto en la Caja (efectivo)
// enlazado por movimiento_id, para que aparezca solo bajo la sección de Efectivo.
// El gasto se agenda en la FECHA DE VENCIMIENTO del remito (cuándo hay que pagarlo);
// si el remito no tiene vencimiento se cae a la fecha de emisión.
// El gasto queda SIN CONFIRMAR: aparece en la Caja pero no descuenta hasta que el
// usuario lo confirme con el ✓. Se marca auto_sync:false a propósito para quedar
// fuera del reconciliador de vencimientos (que si no le reescribiría el concepto).
//   • esRemito=true  → crea/actualiza el gasto (fecha, monto, concepto, efectivo).
//   • esRemito=false → borra el gasto auto-generado del remito (si lo había).
// El llamador solo invoca la rama de borrado cuando el movimiento ES o FUE un remito,
// para no tocar vencimientos auto-sync ni gastos manuales de una factura normal.
async function syncCajaRemito(mov, sub, esRemito) {
  const movId = Number(mov._id);
  if (!esRemito) {
    await borrarCajaRemito(movId);
    return;
  }
  // La Caja refleja el SALDO pendiente del remito (monto − pagos − NC vía FIFO),
  // NO el monto original. Requiere todos los movimientos del subrubro (pagos/NC
  // pueden estar en otro mes). Si el saldo quedó en 0 el remito está saldado y no
  // debe figurar como gasto pendiente: se borra el ítem sin confirmar (nunca uno
  // ya confirmado, que tiene su pago real enlazado).
  const movsSub = await Movimiento.find({ subrubro_id: Number(mov.subrubro_id) }).lean();
  const saldo = computeSaldosFacturas(movsSub).get(movId) ?? (Number(mov.monto) || 0);
  if (saldo <= 0.005) {
    await CajaMovimiento.deleteMany({ movimiento_id: movId, confirmado: false });
    return;
  }
  const set = {
    // El gasto va en la caja del día en que vence el remito, no en el de emisión.
    fecha: mov.fecha_vencimiento || mov.fecha,
    tipo: 'gasto',
    concepto: `Remito — ${sub?.nombre || 'Proveedor'}`,
    monto: saldo,
    metodo: 'efectivo',
    subrubro_id: Number(mov.subrubro_id),
    confirmado: false,
    auto_sync: false,
    es_especial: false,
  };
  // Solo se toca el ítem PENDIENTE del remito (a lo sumo uno, por el índice único
  // parcial). Un ítem ya confirmado es un pago real: nunca se le pisa fecha ni
  // monto. Si el remito tiene pagos parciales confirmados y le queda saldo, el
  // pendiente por el resto se crea o actualiza aparte.
  const existente = await CajaMovimiento.findOne({ movimiento_id: movId, confirmado: false });
  if (existente) {
    await CajaMovimiento.updateOne({ _id: existente._id }, { $set: set });
  } else {
    const cajaId = await Counter.next('caja');
    try {
      await CajaMovimiento.create({ _id: cajaId, movimiento_id: movId, created_at: now(), ...set });
    } catch (err) {
      // Carrera contra el índice único (dos altas simultáneas): el ítem ya existe.
      if (err.code !== 11000) throw err;
    }
  }
}

// Limpia lo que referencia a movimientos, subrubros y rubros que se van a borrar.
// Antes los borrados en cascada dejaban ítems de Caja, productos, recordatorios y la
// configuración apuntando a registros inexistentes.
//   • Caja: los pendientes de esas facturas se borran. Los confirmados se conservan
//     (son plata que realmente salió o entró y sostienen los saldos de cada día)
//     pero se desvinculan: quedan como un gasto/ingreso más, con su concepto.
//   • Productos, recordatorios, CajaConfig (proveedores y rubros sincronizados) y
//     AppConfig (tablas del dashboard) dejan de referenciarlos.
// Se llama ANTES de borrar los movimientos (necesita sus ids).
// `soloMovimientos`: el subrubro sigue existiendo (se vacían sus movimientos), así
// que solo se limpia lo que apunta a los movimientos.
async function limpiarReferencias({ subIds = [], rubroIds = [], soloMovimientos = false }) {
  const movIds = subIds.length ? (await Movimiento.find({ subrubro_id: { $in: subIds } }, { _id: 1 }).lean()).map(m => m._id) : [];
  if (movIds.length) {
    await CajaMovimiento.deleteMany({ movimiento_id: { $in: movIds }, confirmado: false });
    await CajaMovimiento.updateMany(
      { $or: [{ movimiento_id: { $in: movIds } }, { pago_mov_id: { $in: movIds } }, { nc_mov_id: { $in: movIds } }] },
      { $set: { movimiento_id: null, pago_mov_id: null, nc_mov_id: null, subrubro_id: null } }
    );
    await CajaDescarte.deleteMany({ movimiento_id: { $in: movIds } });
  }
  if (subIds.length && !soloMovimientos) {
    await CajaMovimiento.updateMany({ subrubro_id: { $in: subIds } }, { $set: { subrubro_id: null } });
    await Producto.updateMany({ subrubro_id: { $in: subIds } }, { $set: { subrubro_id: null } });
    await Recordatorio.updateMany({}, { $pull: { subrubros_ids: { $in: subIds }, subrubros_prioritarios_ids: { $in: subIds } } });
    await CajaConfig.updateOne({ _id: 'main' }, { $set: { 'proveedores.$[p].subrubro_id': null } }, { arrayFilters: [{ 'p.subrubro_id': { $in: subIds } }] });
  }
  if (rubroIds.length) {
    await Recordatorio.updateMany({ rubro_id: { $in: rubroIds } }, { $set: { rubro_id: null } });
    await CajaConfig.updateOne({ _id: 'main' }, { $pull: { rubros_sync: { $in: rubroIds } } });
    await AppConfig.updateOne({ _id: 'main' }, { $pull: { dashboard_tablas: { $in: rubroIds } } });
  }
}

// Saldo pendiente actual de una factura (monto − pagos − NC, con la misma imputación
// que el resto de la app). null si no existe o no es una factura.
async function saldoFactura(facturaId) {
  const fac = await Movimiento.findById(Number(facturaId)).lean();
  if (!fac || fac.tipo !== 'factura') return null;
  const movs = await Movimiento.find({ subrubro_id: fac.subrubro_id }).lean();
  return computeSaldosFacturas(movs).get(fac._id) ?? (Number(fac.monto) || 0);
}

// Devuelve un ítem de Caja confirmado a pendiente, después de que se borraron su
// pago y su NC de descuento (revertir en Caja, o borrar el pago desde el subrubro).
// Es el único lugar que hace esto, para que las dos vías dejen el mismo estado:
//   • sin descuento, bruto restaurado, sin pago_mov_id / nc_mov_id;
//   • si está vinculado a una factura, vale su saldo actual y absorbe cualquier otro
//     pendiente de la misma factura (el resto de un pago parcial): queda uno solo;
//   • si la factura ya quedó saldada por otros pagos, el ítem sobra y se borra.
async function reabrirItemCaja(cajaId) {
  const item = await CajaMovimiento.findById(Number(cajaId)).lean();
  if (!item) return null;
  let monto = Number(item.monto_bruto ?? item.monto) || 0;
  if (item.movimiento_id != null) {
    const saldo = await saldoFactura(item.movimiento_id);
    if (saldo != null) {
      await CajaMovimiento.deleteMany({ movimiento_id: item.movimiento_id, confirmado: false, _id: { $ne: item._id } });
      if (saldo <= 0.005) {
        await CajaMovimiento.deleteOne({ _id: item._id });
        return null;
      }
      monto = saldo;
    }
  }
  await CajaMovimiento.updateOne(
    { _id: item._id },
    {
      $set: {
        confirmado: false,
        monto,
        descuento: 0,
        descuento_pct: null,
        monto_bruto: null,
        pago_mov_id: null,
        nc_mov_id: null,
      },
    }
  );
  return CajaMovimiento.findById(item._id).lean();
}

// Un pago que nació en la Caja y se edita desde el subrubro: el ítem de Caja que lo
// representa toma la misma fecha, monto y método. Antes quedaban distintos (14 casos
// en producción) porque la sincronización solo iba de Caja a subrubro.
async function syncItemDePagoCaja(pago) {
  if (pago.tipo !== 'pago' || pago.caja_mov_id == null) return;
  const set = { fecha: pago.fecha, monto: Number(pago.pago) || 0 };
  if (pago.metodo_pago) {
    set.metodo = pago.metodo_pago;
    set.banco_id = pago.metodo_pago === 'transferencia' ? (pago.banco_id ?? null) : null;
  }
  await CajaMovimiento.updateOne({ _id: Number(pago.caja_mov_id), pago_mov_id: Number(pago._id), confirmado: true }, { $set: set });
}

// Espeja en la Caja del Día un pago registrado desde un Subrubro (sincronización
// Subrubro → Caja). Un pago del subrubro es una salida de caja real, así que se
// refleja como un gasto CONFIRMADO en la Caja, en la FECHA REAL del pago y con su
// método. Se enlaza por pago_mov_id + origen:'subrubro' para poder mantenerlo en
// sync (editar) o eliminarlo en espejo cuando el pago cambia o se borra.
//   • activo=true  → crea/actualiza el gasto espejo.
//   • activo=false → borra el gasto espejo (si lo había: p. ej. el pago dejó de serlo).
// NO se invoca para pagos que vinieron de la Caja (traen caja_mov_id): esos ya tienen
// su propio ítem en la Caja y crear otro los duplicaría.
async function syncCajaPago(pago, sub, activo) {
  const pagoId = Number(pago._id);
  if (!activo) {
    await CajaMovimiento.deleteMany({ pago_mov_id: pagoId, origen: 'subrubro' });
    return;
  }
  // En un subrubro de tipo DEUDA (dinero a cobrar) el "pago" es un ABONO recibido:
  // entra a la Caja como INGRESO (suma al saldo del día bajo su método), no como
  // gasto. Los ingresos no tienen ciclo de confirmación (confirmado null).
  const esDeuda = sub?.tipo_subrubro === 'deuda';
  const set = {
    // La fecha del gasto/ingreso en Caja es la fecha real del pago (no un vencimiento).
    fecha: pago.fecha,
    tipo: esDeuda ? 'ingreso_extra' : 'gasto',
    concepto: esDeuda ? `Abono — ${sub?.nombre || 'Deuda'}` : `Pago — ${sub?.nombre || 'Subrubro'}`,
    monto: Number(pago.pago) || 0,
    // Un pago sin método definido cae a 'efectivo' (misma convención que la Caja).
    metodo: pago.metodo_pago || 'efectivo',
    // Transferencia: el banco del pago, o el predeterminado si el pago no lo trae.
    banco_id: pago.metodo_pago === 'transferencia' ? (pago.banco_id ?? (await resolverBanco('transferencia', null, { subrubroId: pago.subrubro_id }))) : null,
    subrubro_id: Number(pago.subrubro_id),
    // Un pago concretado entra confirmado y descuenta; un ingreso no lleva confirmación.
    confirmado: esDeuda ? null : true,
    origen: 'subrubro',
    auto_sync: false,
    es_especial: false,
  };
  const existente = await CajaMovimiento.findOne({ pago_mov_id: pagoId, origen: 'subrubro' });
  if (existente) {
    await CajaMovimiento.updateOne({ _id: existente._id }, { $set: set });
  } else {
    const cajaId = await Counter.next('caja');
    try {
      await CajaMovimiento.create({
        _id: cajaId,
        pago_mov_id: pagoId,
        created_at: now(),
        // Clave determinística: un pago genera a lo sumo un ítem de caja espejo.
        idempotency_key: `pago-sync-${pagoId}`,
        ...set,
      });
    } catch (err) {
      // Carrera contra el índice único (idempotency_key): el ítem ya existe.
      if (err.code !== 11000) throw err;
    }
  }
}

// Multi-banco de la Caja del Día. Todo lo que es transferencia (gastos, ingresos,
// empleados, pagos de subrubros, cargas de sumatoria) lleva `banco_id`; el saldo en
// cuenta es un 'saldo_cuenta' por día y por banco. Los movimientos entre bancos
// viven en MovimientoBanco: nunca son gasto ni ingreso.

// Banco que se preselecciona al elegir transferencia: el predeterminado activo o,
// si no hay, el primer activo. null si todavía no hay ningún banco (pre-migración):
// en ese caso las transferencias quedan sin banco, como antes.
async function bancoPredeterminadoId() {
  const b =
    (await Banco.findOne({ es_predeterminado: true, activo: true }, { _id: 1 }).lean()) ||
    (await Banco.findOne({ activo: true }, { _id: 1 }).sort({ orden: 1, _id: 1 }).lean());
  return b?._id ?? null;
}

// Banco de un ítem según su método: efectivo / sin método → null; transferencia →
// el pedido (tiene que existir y, si es nuevo para el ítem, estar activo) o el
// predeterminado.
// Sin banco pedido: el banco por defecto del subrubro (si se pasa `subrubroId` y está
// activo) y, si no, el predeterminado general.
async function resolverBanco(metodo, bancoId, { exigirActivo = true, subrubroId = null } = {}) {
  if (metodo !== 'transferencia') return null;
  if (bancoId !== undefined && bancoId !== null && bancoId !== '') {
    const b = await Banco.findById(Number(bancoId), { nombre: 1, activo: 1 }).lean();
    if (!b) throw errorValidacion('El banco elegido no existe');
    if (exigirActivo && !b.activo) throw errorValidacion(`El banco "${b.nombre}" está desactivado`);
    return b._id;
  }
  return (await bancoDeSubrubro(subrubroId)) ?? bancoPredeterminadoId();
}

// Banco por defecto de un subrubro, solo si sigue activo (null si no tiene / no aplica).
async function bancoDeSubrubro(subrubroId) {
  if (subrubroId == null || subrubroId === '') return null;
  const sub = await Subrubro.findById(Number(subrubroId), { banco_default_id: 1 }).lean();
  if (sub?.banco_default_id == null) return null;
  const b = await Banco.findById(sub.banco_default_id, { activo: 1 }).lean();
  return b?.activo ? b._id : null;
}

// Valida el banco por defecto de un subrubro: null/'' = ninguno; si no, un banco activo.
async function validarBancoDefault(v) {
  if (v === null || v === '' || v === undefined) return null;
  const b = await Banco.findById(Number(v), { nombre: 1, activo: 1 }).lean();
  if (!b) throw errorValidacion('El banco elegido no existe');
  if (!b.activo) throw errorValidacion(`El banco "${b.nombre}" está desactivado`);
  return b._id;
}

// Cuántas veces se usa un banco (decide si se puede borrar o solo desactivar).
async function usosBanco(id) {
  const [caja, movs, sumas, mb] = await Promise.all([
    CajaMovimiento.countDocuments({ banco_id: id }),
    Movimiento.countDocuments({ banco_id: id }),
    MovimientoSumatoria.countDocuments({ banco_id: id }),
    MovimientoBanco.countDocuments({ $or: [{ banco_origen_id: id }, { banco_destino_id: id }] }),
  ]);
  return caja + movs + sumas + mb;
}

// Neto de movimientos entre bancos por banco: { banco_id: +entrada −salida }.
function netoMovimientosBanco(movs) {
  const neto = {};
  for (const m of movs) {
    neto[m.banco_origen_id] = r2((neto[m.banco_origen_id] || 0) - m.monto);
    neto[m.banco_destino_id] = r2((neto[m.banco_destino_id] || 0) + m.monto);
  }
  return neto;
}

// Cierre por banco de un día: saldo cargado − transferencias confirmadas que
// salieron + neto de movimientos entre bancos. null = ese día no se cargó el saldo
// de ese banco. Mismo criterio que la "Resta" de la Caja (el saldo se carga al abrir).
async function cierrePorBanco(fecha) {
  const [saldos, gastos, movsBanco] = await Promise.all([
    CajaMovimiento.aggregate([
      { $match: { fecha, tipo: 'saldo_cuenta', banco_id: { $ne: null } } },
      { $group: { _id: '$banco_id', saldo: { $sum: '$monto' } } },
    ]),
    CajaMovimiento.aggregate([
      { $match: { fecha, tipo: 'gasto', metodo: 'transferencia', confirmado: { $ne: false }, banco_id: { $ne: null } } },
      { $group: { _id: '$banco_id', gastos: { $sum: '$monto' } } },
    ]),
    MovimientoBanco.find({ fecha }, { banco_origen_id: 1, banco_destino_id: 1, monto: 1 }).lean(),
  ]);
  const gastosDe = new Map(gastos.map(g => [g._id, g.gastos]));
  const neto = netoMovimientosBanco(movsBanco);
  const out = {};
  for (const s of saldos) out[s._id] = r2(s.saldo - (gastosDe.get(s._id) || 0) + (neto[s._id] || 0));
  return out;
}

async function validarMovimientoBanco({ fecha, banco_origen_id, banco_destino_id, monto }, actual = null) {
  if (!esFechaValida(fecha)) throw errorValidacion(`Fecha inválida: ${fecha ?? '(vacía)'}`);
  const n = Number(monto);
  if (monto === '' || monto == null || !Number.isFinite(n) || n <= 0) throw errorValidacion('El monto debe ser mayor a 0');
  const o = Number(banco_origen_id),
    d = Number(banco_destino_id);
  if (!Number.isInteger(o) || !Number.isInteger(d)) throw errorValidacion('Elegí el banco de origen y el de destino');
  if (o === d) throw errorValidacion('El banco de origen y el de destino tienen que ser distintos');
  const bancos = await Banco.find({ _id: { $in: [o, d] } }, { nombre: 1, activo: 1 }).lean();
  if (bancos.length !== 2) throw errorValidacion('El banco elegido no existe');
  // Activos al crearlo; al editar, solo se exige si el banco cambia.
  for (const b of bancos) {
    const yaEstaba = actual && (b._id === actual.banco_origen_id || b._id === actual.banco_destino_id);
    if (!b.activo && !yaEstaba) throw errorValidacion(`El banco "${b.nombre}" está desactivado`);
  }
  return { fecha, banco_origen_id: o, banco_destino_id: d, monto: r2(n) };
}

// Subrubros de tipo 'sumatoria': cada carga simplemente suma, por concepto. Viven
// en sus propias colecciones (ConceptoSumatoria / MovimientoSumatoria) para que no
// entren en ningún cálculo de facturas, saldos, deuda, IVA ni dashboard.
//
// El ORIGEN de la carga decide si toca la Caja:
//   • 'caja'     → además de la carga, existe UN espejo en CajaMovimiento (gasto ya
//                  contado, sin ciclo de confirmación) que descuenta del día según el
//                  método. La fuente de verdad es la carga: el espejo se reescribe
//                  desde acá (syncCajaSumatoria) en cada alta/edición y se borra con ella.
//   • 'subrubro' → solo la carga. No existe nada en CajaMovimiento, así que ninguna
//                  consulta de Caja (día, saldo de apertura, historial, gráficas,
//                  reportes, cierres) puede incluirla: el filtro es estructural.

const ORIGENES_SUMATORIA = ['caja', 'subrubro'];
const TIPOS_SUBRUBRO = ['factura', 'deuda', 'sumatoria'];
const MSG_TIPO_SUBRUBRO = "tipo_subrubro debe ser 'factura', 'deuda' o 'sumatoria'";

// Un subrubro sumatoria no tiene facturas, pagos ni notas de crédito.
function errorSubrubroSumatoria(sub) {
  return errorValidacion(`"${sub?.nombre || 'El subrubro'}" es de tipo Sumatoria: cargá sus movimientos por concepto`);
}
const CONCEPTO_MAX = 60;
const DESCRIPCION_MAX = 300;

// Clave de agrupación de conceptos entre subrubros: sin mayúsculas, sin acentos y
// con los espacios colapsados ("Retiro  Mercaderia " === "retiro mercadería").
function normalizarNombreConcepto(nombre) {
  return String(nombre || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

async function getSubrubroSumatoria(subrubroId) {
  const sub = await Subrubro.findById(Number(subrubroId)).lean();
  if (!sub) throw errorNoEncontrado('Subrubro no encontrado');
  if (sub.tipo_subrubro !== 'sumatoria') throw errorValidacion('El subrubro no es de tipo Sumatoria');
  return sub;
}

function errorConflicto(mensaje) {
  const e = new Error(mensaje);
  e.statusCode = 409;
  return e;
}

// Filtro Mongo de cargas de sumatoria a partir de los filtros de la API. `mes`
// (YYYY-MM) tiene prioridad sobre desde/hasta. Las fechas son 'YYYY-MM-DD', así que
// la comparación de strings es la cronológica (usa los índices *_fecha).
function filtroSumatoria({ subrubroIds, mes, desde, hasta, conceptoIds, origen } = {}) {
  const f = {};
  if (subrubroIds) f.subrubro_id = { $in: subrubroIds.map(Number) };
  if (mes) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) throw errorValidacion(`Mes inválido: ${mes}`);
    f.fecha = { $gte: `${mes}-01`, $lte: `${mes}-31` };
  } else if (desde || hasta) {
    if (desde && !esFechaValida(desde)) throw errorValidacion(`Fecha "desde" inválida: ${desde}`);
    if (hasta && !esFechaValida(hasta)) throw errorValidacion(`Fecha "hasta" inválida: ${hasta}`);
    f.fecha = {};
    if (desde) f.fecha.$gte = desde;
    if (hasta) f.fecha.$lte = hasta;
  }
  if (conceptoIds && conceptoIds.length) f.concepto_id = { $in: conceptoIds.map(Number) };
  if (origen) {
    if (!ORIGENES_SUMATORIA.includes(origen)) throw errorValidacion(`Origen inválido: ${origen}`);
    f.origen = origen;
  }
  return f;
}

// Grupo estándar de totales ($sum en Mongo, redondeado al devolver).
const GRUPO_TOTAL = { total: { $sum: '$monto' }, cantidad: { $sum: 1 } };
const totalR2 = g => ({ total: r2(g?.total), cantidad: g?.cantidad || 0 });

// Crea / actualiza el espejo en la Caja de una carga con origen 'caja'. Es un gasto
// del día con confirmado:null (sin botón "Pagar" ni "Sin confirmar": ya descontó),
// enlazado por sumatoria_mov_id (único). Devuelve el _id del ítem de Caja.
async function syncCajaSumatoria(mov, sub, concepto) {
  if (mov.origen !== 'caja') return null;
  const set = {
    fecha: mov.fecha,
    tipo: 'gasto',
    concepto: `${sub?.nombre || 'Sumatoria'} — ${concepto?.nombre || 'Concepto'}`,
    monto: Number(mov.monto) || 0,
    metodo: mov.metodo,
    banco_id: mov.metodo === 'transferencia' ? (mov.banco_id ?? null) : null,
    subrubro_id: Number(mov.subrubro_id),
    movimiento_id: null,
    confirmado: null,
    origen: 'sumatoria',
    auto_sync: false,
    // Los retiros (efectivo/transferencia) que salen de la Caja cuentan siempre como
    // pago especial (reporte de caja y Gráficas los separan).
    es_especial: true,
  };
  const existente = await CajaMovimiento.findOne({ sumatoria_mov_id: Number(mov._id) }, { _id: 1 }).lean();
  if (existente) {
    await CajaMovimiento.updateOne({ _id: existente._id }, { $set: set });
    return existente._id;
  }
  const cajaId = await Counter.next('caja');
  try {
    await CajaMovimiento.create({ _id: cajaId, sumatoria_mov_id: Number(mov._id), created_at: now(), ...set });
    return cajaId;
  } catch (err) {
    // Carrera contra el único parcial de sumatoria_mov_id: el espejo ya existe.
    if (err.code !== 11000) throw err;
    const ganador = await CajaMovimiento.findOne({ sumatoria_mov_id: Number(mov._id) }, { _id: 1 }).lean();
    if (!ganador) throw err;
    await CajaMovimiento.updateOne({ _id: ganador._id }, { $set: set });
    return ganador._id;
  }
}

// Re-escribe los espejos de Caja de las cargas que matchean `filtro` (p. ej. al
// renombrar un concepto o el subrubro: el concepto del ítem de Caja lleva ambos).
async function resyncEspejosSumatoria(filtro) {
  const movs = await MovimientoSumatoria.find({ ...filtro, origen: 'caja' }).lean();
  if (movs.length === 0) return;
  const [subs, conceptos] = await Promise.all([
    Subrubro.find({ _id: { $in: [...new Set(movs.map(m => m.subrubro_id))] } }).lean(),
    ConceptoSumatoria.find({ _id: { $in: [...new Set(movs.map(m => m.concepto_id))] } }).lean(),
  ]);
  const subMap = new Map(subs.map(s => [s._id, s]));
  const conMap = new Map(conceptos.map(c => [c._id, c]));
  for (const m of movs) await syncCajaSumatoria(m, subMap.get(m.subrubro_id), conMap.get(m.concepto_id));
}

// Borrado / vaciado de subrubros sumatoria. Mismo criterio que limpiarReferencias
// para los pagos confirmados: el espejo de Caja es plata que realmente salió y
// sostiene el saldo de ese día, así que NO se borra: se desvincula y queda como un
// gasto más, con su concepto. Las cargas (y opcionalmente los conceptos) se borran.
async function limpiarSumatorias(subIds, { borrarConceptos = false } = {}) {
  if (!subIds.length) return 0;
  const movIds = (await MovimientoSumatoria.find({ subrubro_id: { $in: subIds } }, { _id: 1 }).lean()).map(m => m._id);
  if (movIds.length) {
    await CajaMovimiento.updateMany({ sumatoria_mov_id: { $in: movIds } }, { $set: { sumatoria_mov_id: null, origen: null, subrubro_id: null } });
  }
  const { deletedCount } = await MovimientoSumatoria.deleteMany({ subrubro_id: { $in: subIds } });
  if (borrarConceptos) await ConceptoSumatoria.deleteMany({ subrubro_id: { $in: subIds } });
  return deletedCount || 0;
}

// Valida un concepto para una carga. `cambia` = el concepto es nuevo para la carga
// (alta, o edición que lo cambia): recién ahí se exige que esté activo y, si la
// carga es de Caja, que se ofrezca en la Caja. Mantener el concepto actual de una
// carga vieja siempre se permite aunque después se haya desactivado.
async function validarConceptoCarga(conceptoId, sub, origen, cambia) {
  const concepto = await ConceptoSumatoria.findById(Number(conceptoId)).lean();
  if (!concepto || concepto.subrubro_id !== sub._id) throw errorValidacion('Elegí un concepto válido del subrubro');
  if (cambia && !concepto.activo) throw errorValidacion(`El concepto "${concepto.nombre}" está desactivado`);
  if (cambia && origen === 'caja' && !concepto.mostrar_en_caja) {
    throw errorValidacion(`El concepto "${concepto.nombre}" no se carga desde la Caja del Día`);
  }
  return concepto;
}

function validarMontoSumatoria(monto) {
  const n = Number(monto);
  if (monto === '' || monto == null || !Number.isFinite(n) || n <= 0) throw errorValidacion('El monto debe ser mayor a 0');
  return r2(n);
}

function validarFechaSumatoria(fecha) {
  if (!esFechaValida(fecha)) throw errorValidacion(`Fecha inválida: ${fecha ?? '(vacía)'}`);
  validarFecha(fecha);
  return fecha;
}

function validarDescripcion(d) {
  const s = String(d ?? '').trim();
  if (s.length > DESCRIPCION_MAX) throw errorValidacion(`La descripción no puede superar ${DESCRIPCION_MAX} caracteres`);
  return s;
}

// Carga lista para la respuesta: con nombres legibles (quedan en la auditoría).
async function cargaConNombres(movId) {
  const m = await MovimientoSumatoria.findById(Number(movId)).lean();
  if (!m) return null;
  const [sub, concepto] = await Promise.all([
    Subrubro.findById(m.subrubro_id, { nombre: 1 }).lean(),
    ConceptoSumatoria.findById(m.concepto_id, { nombre: 1 }).lean(),
  ]);
  return { ...withId(m), subrubro_nombre: sub?.nombre || null, concepto_nombre: concepto?.nombre || null };
}

const db = {
  async getLocales() {
    return withIds(await Local.find().sort({ nombre: 1 }).lean());
  },
  async createLocal(nombre, icon = '🏠') {
    const id = await Counter.next('locales');
    return withId((await Local.create({ _id: id, nombre, icon, created_at: now() })).toObject());
  },
  async updateLocal(id, nombre, icon) {
    const upd = {};
    if (nombre !== undefined) upd.nombre = nombre;
    if (icon !== undefined) upd.icon = icon;
    await Local.findByIdAndUpdate(Number(id), upd);
  },
  async deleteLocal(id) {
    const iid = Number(id);
    const rubros = await Rubro.find({ local_id: iid }, { _id: 1 }).lean();
    const rubroIds = rubros.map(r => r._id);
    const subs = await Subrubro.find({ rubro_id: { $in: rubroIds } }, { _id: 1 }).lean();
    const subIds = subs.map(s => s._id);
    await limpiarReferencias({ subIds, rubroIds });
    await limpiarSumatorias(subIds, { borrarConceptos: true });
    await Movimiento.deleteMany({ subrubro_id: { $in: subIds } });
    await Subrubro.deleteMany({ rubro_id: { $in: rubroIds } });
    await Campo.deleteMany({ rubro_id: { $in: rubroIds } });
    await Categoria.deleteMany({ rubro_id: { $in: rubroIds } });
    await ImportConfig.deleteMany({ rubro_id: { $in: rubroIds } });
    await Rubro.deleteMany({ local_id: iid });
    await Local.findByIdAndDelete(iid);
  },

  async getRubros(localId) {
    const filter = localId !== undefined ? { local_id: Number(localId) } : {};
    return withIds(await Rubro.find(filter).sort({ nombre: 1 }).lean());
  },
  async createRubro(nombre, localId) {
    const existing = await Rubro.findOne({ local_id: Number(localId), nombre: { $regex: new RegExp(`^${escaparRegex(String(nombre).trim())}$`, 'i') } });
    if (existing) throw errorValidacion('El rubro ya existe en este local');
    const id = await Counter.next('rubros');
    return withId((await Rubro.create({ _id: id, nombre, local_id: Number(localId), created_at: now() })).toObject());
  },
  async updateRubro(id, nombre, icon) {
    const upd = {};
    if (nombre !== undefined) upd.nombre = nombre;
    if (icon !== undefined) upd.icon = icon;
    await Rubro.findByIdAndUpdate(Number(id), upd);
  },
  async deleteRubro(id) {
    const iid = Number(id);
    const subs = await Subrubro.find({ rubro_id: iid }, { _id: 1 }).lean();
    const subIds = subs.map(s => s._id);
    await limpiarReferencias({ subIds, rubroIds: [iid] });
    await limpiarSumatorias(subIds, { borrarConceptos: true });
    await Movimiento.deleteMany({ subrubro_id: { $in: subIds } });
    await Subrubro.deleteMany({ rubro_id: iid });
    await Campo.deleteMany({ rubro_id: iid });
    await Categoria.deleteMany({ rubro_id: iid });
    await ImportConfig.deleteMany({ rubro_id: iid });
    await Rubro.findByIdAndDelete(iid);
  },
  async getRubro(id) {
    return Rubro.findById(Number(id)).lean();
  },

  async getImportConfig(rubroId) {
    return ImportConfig.findOne({ rubro_id: Number(rubroId) }).lean();
  },
  async saveImportConfig(rubroId, mapping, mode) {
    const cfg = { rubro_id: Number(rubroId), mapping, mode, updated_at: now() };
    await ImportConfig.findOneAndUpdate({ rubro_id: Number(rubroId) }, cfg, { upsert: true });
    return cfg;
  },

  async getCampos(rubroId) {
    return withIds(
      await Campo.find({ rubro_id: Number(rubroId) })
        .sort({ orden: 1 })
        .lean()
    );
  },
  async createCampo(rubroId, nombre, tipo = 'texto', orden = 0) {
    const id = await Counter.next('campos_rubro');
    return withId((await Campo.create({ _id: id, rubro_id: Number(rubroId), nombre, tipo, orden: Number(orden) })).toObject());
  },
  async updateCampo(id, nombre, tipo, orden) {
    const upd = { nombre, tipo };
    if (orden !== undefined) upd.orden = Number(orden);
    await Campo.findByIdAndUpdate(Number(id), upd);
  },
  async deleteCampo(id) {
    await Campo.findByIdAndDelete(Number(id));
  },

  async getCategorias(rubroId) {
    return withIds(await Categoria.find({ rubro_id: Number(rubroId) }).lean());
  },
  async createCategoria(rubroId, nombre, operacion, tipo_calculo = 'fijo', porcentaje_default = null) {
    const id = await Counter.next('categorias_movimiento');
    return withId(
      (
        await Categoria.create({
          _id: id,
          rubro_id: Number(rubroId),
          nombre,
          operacion,
          tipo_calculo,
          porcentaje_default: porcentaje_default ? Number(porcentaje_default) : null,
        })
      ).toObject()
    );
  },
  async updateCategoria(id, nombre, operacion, tipo_calculo = 'fijo', porcentaje_default = null) {
    await Categoria.findByIdAndUpdate(Number(id), {
      nombre,
      operacion,
      tipo_calculo,
      porcentaje_default: porcentaje_default ? Number(porcentaje_default) : null,
    });
  },
  async deleteCategoria(id) {
    await Categoria.findByIdAndDelete(Number(id));
  },

  async getSubrubros(rubroId) {
    return withIds(
      await Subrubro.find({ rubro_id: Number(rubroId) })
        .sort({ nombre: 1 })
        .lean()
    );
  },
  async createSubrubro(rubroId, nombre, montoBase = 0, extra = {}) {
    const id = await Counter.next('subrubros');
    const doc = {
      _id: id,
      rubro_id: Number(rubroId),
      nombre,
      monto_base: Number(montoBase),
      created_at: now(),
    };
    if (extra.cuit !== undefined) doc.cuit = String(extra.cuit || '').trim();
    if (extra.cbu !== undefined) doc.cbu = String(extra.cbu || '').trim();
    if (extra.alias !== undefined) doc.alias = String(extra.alias || '').trim();
    if (extra.razon_social !== undefined) doc.razon_social = String(extra.razon_social || '').trim();
    if (extra.notas !== undefined) doc.notas = String(extra.notas || '').trim();
    if (extra.dia_vencimiento !== undefined && extra.dia_vencimiento !== null && extra.dia_vencimiento !== '') {
      const d = Number(extra.dia_vencimiento);
      if (!Number.isInteger(d) || d < 1 || d > 365) throw errorValidacion('dia_vencimiento debe ser un entero entre 1 y 365');
      doc.dia_vencimiento = d;
    }
    if (extra.modo_vencimiento !== undefined && extra.modo_vencimiento !== null && extra.modo_vencimiento !== '') {
      if (!['dias', 'dia_semana', 'dia_mes'].includes(extra.modo_vencimiento))
        throw errorValidacion("modo_vencimiento debe ser 'dias', 'dia_semana' o 'dia_mes'");
      doc.modo_vencimiento = extra.modo_vencimiento;
    }
    if (extra.dia_semana_vencimiento !== undefined && extra.dia_semana_vencimiento !== null && extra.dia_semana_vencimiento !== '') {
      const w = Number(extra.dia_semana_vencimiento);
      if (!Number.isInteger(w) || w < 0 || w > 6) throw errorValidacion('dia_semana_vencimiento debe ser un entero entre 0 (domingo) y 6 (sábado)');
      doc.dia_semana_vencimiento = w;
    }
    if (extra.dia_mes_vencimiento !== undefined && extra.dia_mes_vencimiento !== null && extra.dia_mes_vencimiento !== '') {
      const dm = Number(extra.dia_mes_vencimiento);
      if (!Number.isInteger(dm) || dm < 1 || dm > 31) throw errorValidacion('dia_mes_vencimiento debe ser un entero entre 1 y 31');
      doc.dia_mes_vencimiento = dm;
    }
    if (extra.metodo_pago_default !== undefined && extra.metodo_pago_default !== null && extra.metodo_pago_default !== '') {
      if (!['efectivo', 'transferencia', 'ambas'].includes(extra.metodo_pago_default))
        throw errorValidacion("metodo_pago_default debe ser 'efectivo', 'transferencia' o 'ambas'");
      doc.metodo_pago_default = extra.metodo_pago_default;
    }
    if (extra.tipo_subrubro !== undefined && extra.tipo_subrubro !== null && extra.tipo_subrubro !== '') {
      if (!TIPOS_SUBRUBRO.includes(extra.tipo_subrubro)) throw errorValidacion(MSG_TIPO_SUBRUBRO);
      doc.tipo_subrubro = extra.tipo_subrubro;
    }
    // El descuento por pago no aplica a las deudas a cobrar ni a las sumatorias: se fuerza false.
    if (extra.banco_default_id !== undefined) doc.banco_default_id = await validarBancoDefault(extra.banco_default_id);
    if (extra.aplica_descuento !== undefined) {
      doc.aplica_descuento = !doc.tipo_subrubro || doc.tipo_subrubro === 'factura' ? Boolean(extra.aplica_descuento) : false;
    }
    // Conceptos iniciales de una sumatoria (el formulario ofrece los sugeridos,
    // editables): se validan antes de crear el subrubro para no dejarlo a medias.
    const conceptosIniciales = [];
    if (doc.tipo_subrubro === 'sumatoria' && Array.isArray(extra.conceptos)) {
      const vistos = new Set();
      for (const c of extra.conceptos) {
        const nombreC = String(c?.nombre || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!nombreC) continue;
        if (nombreC.length > CONCEPTO_MAX) throw errorValidacion(`El concepto "${nombreC}" supera ${CONCEPTO_MAX} caracteres`);
        const norm = normalizarNombreConcepto(nombreC);
        if (vistos.has(norm)) throw errorValidacion(`El concepto "${nombreC}" está repetido`);
        vistos.add(norm);
        conceptosIniciales.push({ nombre: nombreC, mostrar_en_caja: c?.mostrar_en_caja !== false, color: c?.color || null });
      }
    }
    const creado = withId((await Subrubro.create(doc)).toObject());
    for (const c of conceptosIniciales) await this.createConceptoSumatoria(id, c);
    return creado;
  },
  async updateSubrubro(id, fields = {}) {
    const upd = {};
    if (fields.nombre !== undefined) upd.nombre = fields.nombre;
    if (fields.monto_base !== undefined) upd.monto_base = Number(fields.monto_base);
    if (fields.icon !== undefined) upd.icon = fields.icon;
    if (fields.cuit !== undefined) upd.cuit = String(fields.cuit || '').trim();
    if (fields.cbu !== undefined) upd.cbu = String(fields.cbu || '').trim();
    if (fields.alias !== undefined) upd.alias = String(fields.alias || '').trim();
    if (fields.razon_social !== undefined) upd.razon_social = String(fields.razon_social || '').trim();
    if (fields.notas !== undefined) upd.notas = String(fields.notas || '').trim();
    if (fields.dia_vencimiento !== undefined) {
      if (fields.dia_vencimiento === null || fields.dia_vencimiento === '') {
        upd.dia_vencimiento = null;
      } else {
        const d = Number(fields.dia_vencimiento);
        if (!Number.isInteger(d) || d < 1 || d > 365) throw errorValidacion('dia_vencimiento debe ser un entero entre 1 y 365');
        upd.dia_vencimiento = d;
      }
    }
    if (fields.modo_vencimiento !== undefined) {
      const m = fields.modo_vencimiento || 'dias';
      if (!['dias', 'dia_semana', 'dia_mes'].includes(m)) throw errorValidacion("modo_vencimiento debe ser 'dias', 'dia_semana' o 'dia_mes'");
      upd.modo_vencimiento = m;
    }
    if (fields.dia_semana_vencimiento !== undefined) {
      if (fields.dia_semana_vencimiento === null || fields.dia_semana_vencimiento === '') {
        upd.dia_semana_vencimiento = null;
      } else {
        const w = Number(fields.dia_semana_vencimiento);
        if (!Number.isInteger(w) || w < 0 || w > 6) throw errorValidacion('dia_semana_vencimiento debe ser un entero entre 0 (domingo) y 6 (sábado)');
        upd.dia_semana_vencimiento = w;
      }
    }
    if (fields.dia_mes_vencimiento !== undefined) {
      if (fields.dia_mes_vencimiento === null || fields.dia_mes_vencimiento === '') {
        upd.dia_mes_vencimiento = null;
      } else {
        const dm = Number(fields.dia_mes_vencimiento);
        if (!Number.isInteger(dm) || dm < 1 || dm > 31) throw errorValidacion('dia_mes_vencimiento debe ser un entero entre 1 y 31');
        upd.dia_mes_vencimiento = dm;
      }
    }
    if (fields.metodo_pago_default !== undefined) {
      const mp = fields.metodo_pago_default || 'ambas';
      if (!['efectivo', 'transferencia', 'ambas'].includes(mp)) throw errorValidacion("metodo_pago_default debe ser 'efectivo', 'transferencia' o 'ambas'");
      upd.metodo_pago_default = mp;
    }
    if (fields.tipo_subrubro !== undefined) {
      const ts = fields.tipo_subrubro || 'factura';
      if (!TIPOS_SUBRUBRO.includes(ts)) throw errorValidacion(MSG_TIPO_SUBRUBRO);
      upd.tipo_subrubro = ts;
    }
    const previo = await Subrubro.findById(Number(id)).lean();
    if (!previo) throw errorNoEncontrado('Subrubro no encontrado');
    const tipoPrevio = previo.tipo_subrubro || 'factura';
    // Sumatoria ↔ factura/deuda guardan sus datos en colecciones distintas: convertir
    // un subrubro con datos dejaría sus cargas o sus facturas invisibles. Solo se
    // permite mientras está vacío.
    if (upd.tipo_subrubro !== undefined && upd.tipo_subrubro !== tipoPrevio && (upd.tipo_subrubro === 'sumatoria' || tipoPrevio === 'sumatoria')) {
      const conDatos =
        tipoPrevio === 'sumatoria' ? await MovimientoSumatoria.exists({ subrubro_id: previo._id }) : await Movimiento.exists({ subrubro_id: previo._id });
      if (conDatos) {
        throw errorValidacion(
          tipoPrevio === 'sumatoria'
            ? 'El subrubro tiene cargas de sumatoria: no se puede cambiar de tipo'
            : 'El subrubro tiene movimientos: no se puede convertir en Sumatoria'
        );
      }
    }
    if (fields.aplica_descuento !== undefined) upd.aplica_descuento = Boolean(fields.aplica_descuento);
    // Banco por defecto (multi-banco). No cambia pagos ya cargados.
    if (fields.banco_default_id !== undefined) {
      const mismo = (fields.banco_default_id ?? null) !== null && fields.banco_default_id !== '' && Number(fields.banco_default_id) === previo.banco_default_id;
      upd.banco_default_id = mismo ? previo.banco_default_id : await validarBancoDefault(fields.banco_default_id);
    }
    // Una deuda a cobrar o una sumatoria nunca llevan descuento por pago: si el
    // subrubro pasa a ese tipo (ahora o ya lo era y no se está cambiando), el flag se apaga.
    const tipoFinal = upd.tipo_subrubro ?? tipoPrevio;
    if (tipoFinal === 'deuda' || tipoFinal === 'sumatoria') upd.aplica_descuento = false;
    await Subrubro.findByIdAndUpdate(Number(id), upd);
    // El concepto de los espejos de Caja de una sumatoria lleva el nombre del subrubro.
    if (tipoFinal === 'sumatoria' && upd.nombre !== undefined && upd.nombre !== previo.nombre) {
      await resyncEspejosSumatoria({ subrubro_id: previo._id });
    }
    // Si se fijó un método de pago ('efectivo'/'transferencia'), aplicarlo a TODOS los
    // pagos existentes del subrubro (el método del subrubro manda). Con 'ambas' no se toca nada.
    if (upd.metodo_pago_default === 'efectivo' || upd.metodo_pago_default === 'transferencia') {
      await Movimiento.updateMany(
        { subrubro_id: Number(id), tipo: 'pago', metodo_pago: { $ne: upd.metodo_pago_default } },
        { $set: { metodo_pago: upd.metodo_pago_default } }
      );
    }
    // Si cambió algún campo de vencimiento, regenerar el vencimiento de las facturas
    // pendientes del subrubro para que reflejen la regla nueva (la regla del subrubro manda).
    const cambioVenc = ['modo_vencimiento', 'dia_vencimiento', 'dia_semana_vencimiento', 'dia_mes_vencimiento'].some(k => fields[k] !== undefined);
    if (cambioVenc) await recomputarVencimientosSubrubro(Number(id));
    // Si cambió el tipo de subrubro, re-espejar en Caja todos los pagos existentes
    // (no originados en la Caja): un abono de deuda es un INGRESO, un pago de
    // proveedor es un gasto. El espejo viejo con el signo equivocado se reescribe.
    if (upd.tipo_subrubro !== undefined) {
      const iid = Number(id);
      const subNuevo = await Subrubro.findById(iid).lean();
      const pagos = await Movimiento.find({ subrubro_id: iid, tipo: 'pago', caja_mov_id: null }).lean();
      for (const p of pagos) await syncCajaPago(p, subNuevo, true);
      // Conversión a DEUDA: limpiar la "memoria" de proveedor que quedó en Caja.
      //   • Los remitos dejan de serlo (una deuda a cobrar nunca es un remito) y
      //   • los GASTOS sin confirmar que apuntaban a facturas de este subrubro
      //     (remitos + vencimientos auto-sync) se borran: el próximo auto-sync los
      //     recrea con el signo correcto (ingreso pendiente de cobro).
      if (upd.tipo_subrubro === 'deuda') {
        await Movimiento.updateMany({ subrubro_id: iid, tipo: 'factura', documento: 'remito' }, { $set: { documento: 'factura' } });
        const factIds = (await Movimiento.find({ subrubro_id: iid, tipo: 'factura' }, { _id: 1 }).lean()).map(m => m._id);
        if (factIds.length) {
          await CajaMovimiento.deleteMany({ movimiento_id: { $in: factIds }, tipo: 'gasto', confirmado: false });
        }
      }
    }
  },
  async deleteSubrubro(id) {
    const iid = Number(id);
    await limpiarReferencias({ subIds: [iid] });
    await limpiarSumatorias([iid], { borrarConceptos: true });
    await Movimiento.deleteMany({ subrubro_id: iid });
    await Subrubro.findByIdAndDelete(iid);
  },
  async getSubrubro(id) {
    return Subrubro.findById(Number(id)).lean();
  },

  // `opts` acota el período mostrado, de forma excluyente:
  //   { anio, mes }     → ese mes completo
  //   { desde, hasta }  → rango de fechas ISO (cualquiera de los dos es opcional)
  //   {}                → histórico completo
  // Los movimientos SIN fecha quedan fuera de cualquier período acotado (mismo
  // criterio que ya usaba el filtro por mes y que usa el export a Excel).
  async getMovimientos(subrubroId, opts = {}) {
    const { anio, mes, desde, hasta } = opts;
    const iid = Number(subrubroId);
    const filter = { subrubro_id: iid };
    if (anio && mes) {
      const prefix = `${anio}-${String(mes).padStart(2, '0')}`;
      filter.fecha = { $regex: `^${prefix}` };
    } else if (desde || hasta) {
      // `fecha` se guarda como 'YYYY-MM-DD', así que el orden lexicográfico es el
      // cronológico y la comparación de strings alcanza (usa el índice subrubro_id+fecha).
      filter.fecha = {};
      if (desde) filter.fecha.$gte = desde;
      if (hasta) filter.fecha.$lte = hasta;
    }
    const acotado = Boolean((anio && mes) || desde || hasta);
    const movs = await Movimiento.find(filter).lean();
    // El saldo por factura necesita TODOS los movimientos del subrubro: una NC o
    // un pago vinculado puede estar en un mes distinto al de la factura.
    const todos = acotado ? await Movimiento.find({ subrubro_id: iid }).lean() : movs;
    const { saldos, porFactura, porPago } = computeAplicaciones(todos);
    // Cada movimiento viaja con su lado de la relación factura ↔ pago/NC para que
    // el frontend pueda resaltar el vínculo sin recalcular la imputación.
    const conSaldo = movs.map(m => {
      if (m.tipo === 'factura') {
        return { ...m, saldo: saldos.get(m._id) ?? (m.monto || 0), pagos_aplicados: porFactura.get(m._id) || [] };
      }
      if (m.tipo === 'pago' || m.tipo === 'nota_credito') {
        const traza = porPago.get(m._id);
        return { ...m, facturas_aplicadas: traza?.aplicado || [], sin_aplicar: traza?.sin_aplicar ?? r2(m.pago) };
      }
      return m;
    });
    // Dentro de cada día: primero facturas (ingresos, +), luego pagos/NC/ajustes
    // (egresos, −). Misma detección de "factura" que usa el frontend.
    const rankTipo = m => (m.tipo === 'factura' || (!m.tipo && (m.monto || 0) > 0) ? 0 : 1);
    return withIds(
      conSaldo.sort((a, b) => {
        if (!a.fecha && !b.fecha) return rankTipo(a) - rankTipo(b) || a._id - b._id;
        if (!a.fecha) return 1;
        if (!b.fecha) return -1;
        return a.fecha.localeCompare(b.fecha) || rankTipo(a) - rankTipo(b) || a._id - b._id;
      })
    );
  },

  async createMovimiento(
    subrubroId,
    {
      monto = 0,
      pago = 0,
      fecha,
      fecha_vencimiento = null,
      campos_extra = {},
      tipo,
      concepto = '',
      metodo_pago = null,
      banco_id = null,
      caja_mov_id = null,
      documento = null,
      facturas_vinculadas_ids = [],
      percepcion_iva = 0,
      ingresos_brutos = 0,
      idempotency_key = null,
    }
  ) {
    const sub = await Subrubro.findById(Number(subrubroId));
    if (!sub) throw errorNoEncontrado('Subrubro no encontrado');
    if (sub.tipo_subrubro === 'sumatoria') throw errorSubrubroSumatoria(sub);
    // Guarda de idempotencia: si ya existe un movimiento con esta clave, es un
    // reintento de la misma alta → devolver el existente sin crear un duplicado.
    if (idempotency_key) {
      const existente = await findMovByIdemKey(idempotency_key);
      if (existente) {
        logger.warn(
          { idempotency_key, movimiento_id: existente._id, subrubro_id: existente.subrubro_id },
          'Alta de movimiento duplicada evitada (idempotency_key)'
        );
        return withId(existente);
      }
    }
    // Los pagos programados desde Caja se fechan en el vencimiento de la factura,
    // que puede ser futuro; en ese caso no aplicamos la validación de "no posterior
    // a hoy". El resto de los movimientos sí la conservan.
    if (caja_mov_id == null) validarFecha(fecha);
    validarMovimiento({ tipo, fecha, fecha_vencimiento, monto, pago });
    const tipoFinal = tipo || (Number(monto) > 0 ? 'factura' : 'pago');
    if (tipoFinal === 'factura' && !(Number(monto) > 0)) throw errorValidacion('El monto de la factura debe ser mayor a 0');
    if (tipoFinal !== 'factura' && !(Number(pago) > 0)) throw errorValidacion('El monto del pago o la nota de crédito debe ser mayor a 0');
    // Auto-vencimiento: si es una factura sin fecha_vencimiento y el subrubro tiene
    // configurado un criterio de vencimiento, calcularlo según el modo activo
    // ('dias' = N días desde la emisión / 'dia_semana' = próximo día fijo de la semana).
    let venc = fecha_vencimiento || null;
    // Un vencimiento manual nunca puede ser anterior a la emisión (el automático
    // ya lo garantiza por construcción).
    if (venc && fecha && venc < fecha) {
      const e = new Error('La fecha de vencimiento no puede ser anterior a la fecha de emisión');
      e.statusCode = 400;
      throw e;
    }
    if (!venc && tipoFinal === 'factura' && fecha) {
      venc = calcularVencimientoSub(fecha, sub);
    }
    let metodo = normalizarMetodoPago(metodo_pago);
    const id = await Counter.next('movimientos');
    // documento (factura/remito) solo tiene sentido para tipo='factura'. En un
    // subrubro DEUDA no existe el remito (es dinero a cobrar, no un gasto en
    // efectivo): se fuerza 'factura' para que nunca dispare syncCajaRemito.
    const docFinal = tipoFinal === 'factura' ? (sub.tipo_subrubro === 'deuda' ? 'factura' : documento || 'factura') : null;
    // Remito: se paga en efectivo en el acto y el método no es editable.
    if (docFinal === 'remito') metodo = 'efectivo';
    // Banco: solo un PAGO por transferencia lo lleva (una factura con método
    // transferencia todavía no salió de ningún banco: se elige al pagarla).
    const bancoFinal = tipoFinal === 'pago' ? await resolverBanco(metodo, banco_id, { subrubroId }) : null;
    // Vinculación explícita de facturas: solo aplica a pagos / notas de crédito.
    // Si el pago se vincula a una factura puntual, `recalcularPagos` marca esa
    // factura como pagada respetando la elección del usuario (sin tocar las
    // facturas anteriores pendientes).
    const vinculadas = tipoFinal === 'factura' ? [] : (facturas_vinculadas_ids || []).map(Number);
    // Pago/NC vinculado: capturar los saldos previos (alimentan el detalle de
    // aplicación para auditoría) y validar que una NC no supere el saldo pendiente.
    let saldosAntes = null;
    if (vinculadas.length && (tipoFinal === 'pago' || tipoFinal === 'nota_credito')) {
      const movsPrev = await Movimiento.find({ subrubro_id: Number(subrubroId) }).lean();
      saldosAntes = computeSaldosFacturas(movsPrev);
      if (tipoFinal === 'nota_credito') validarSaldoNC(saldosAntes, vinculadas, pago);
    }
    try {
      await Movimiento.create({
        _id: id,
        subrubro_id: Number(subrubroId),
        fecha,
        monto: Number(monto) || 0,
        pago: Number(pago) || 0,
        tipo: tipoFinal,
        facturas_vinculadas_ids: vinculadas,
        pagado: false,
        fecha_vencimiento: venc,
        campos_extra: campos_extra || {},
        concepto: concepto || '',
        // Percepciones/retenciones: solo tienen sentido en facturas/NC, pero se
        // guardan siempre (0 por defecto). No afectan el `monto`. Un remito nunca
        // lleva percepciones.
        percepcion_iva: docFinal === 'remito' ? 0 : Number(percepcion_iva) || 0,
        ingresos_brutos: docFinal === 'remito' ? 0 : Number(ingresos_brutos) || 0,
        metodo_pago: metodo,
        banco_id: bancoFinal,
        documento: docFinal,
        caja_mov_id: caja_mov_id != null ? Number(caja_mov_id) : null,
        idempotency_key: idempotency_key ? String(idempotency_key) : null,
        _ajuste_pago_id: null,
        created_at: now(),
      });
    } catch (err) {
      // Backstop de carrera: dos altas con la misma clave en paralelo. El índice
      // único garantiza que solo una gane; la perdedora recupera la ganadora.
      if (err.code === 11000 && idempotency_key) {
        const existente = await findMovByIdemKey(idempotency_key);
        if (existente) {
          logger.warn({ idempotency_key, movimiento_id: existente._id }, 'Alta de movimiento duplicada evitada por índice único (carrera)');
          return withId(existente);
        }
      }
      throw err;
    }
    await recalcularPagos(subrubroId);
    // Remito → gasto automático (sin confirmar) en la Caja del Día, en efectivo.
    if (docFinal === 'remito' && caja_mov_id == null) {
      await syncCajaRemito({ _id: id, fecha, fecha_vencimiento: venc, monto, subrubro_id: subrubroId }, sub, true);
    }
    // Pago registrado desde el Subrubro → reflejarlo como gasto confirmado en la
    // Caja del Día (sincronización Subrubro → Caja). Solo si NO vino de la Caja
    // (caja_mov_id null): un pago originado en la Caja ya tiene allí su ítem.
    if (tipoFinal === 'pago' && caja_mov_id == null) {
      await syncCajaPago({ _id: id, fecha, pago: Number(pago) || 0, metodo_pago: metodo, banco_id: bancoFinal, subrubro_id: subrubroId }, sub, true);
    }
    const creado = withId(await Movimiento.findById(id).lean());
    // Detalle de aplicación por factura (queda en Audit vía la respuesta).
    if (saldosAntes) {
      const movsPost = await Movimiento.find({ subrubro_id: Number(subrubroId) }).lean();
      creado.aplicaciones = armarAplicaciones(vinculadas, saldosAntes, movsPost);
    }
    return creado;
  },

  async updateMovimiento(
    id,
    {
      monto = 0,
      pago = 0,
      fecha,
      fecha_vencimiento = null,
      campos_extra = {},
      tipo,
      concepto = '',
      metodo_pago,
      banco_id,
      documento,
      percepcion_iva,
      ingresos_brutos,
    }
  ) {
    const mov = await Movimiento.findById(Number(id));
    if (!mov) throw errorNoEncontrado('Movimiento no encontrado');
    // Estado previo: para saber si hay que limpiar el gasto de caja de un remito
    // que dejó de serlo (o quedó como pago/NC), o el espejo de Caja de un pago.
    validarMovimiento({ tipo, fecha, fecha_vencimiento, monto, pago });
    const eraRemito = mov.tipo === 'factura' && mov.documento === 'remito';
    const eraPago = mov.tipo === 'pago';
    const veniaDeCaja = mov.caja_mov_id != null;
    validarFecha(fecha);
    // Misma regla que en el alta: el vencimiento nunca puede ser anterior a la emisión.
    if (fecha_vencimiento && fecha && fecha_vencimiento < fecha) {
      const e = new Error('La fecha de vencimiento no puede ser anterior a la fecha de emisión');
      e.statusCode = 400;
      throw e;
    }
    mov.monto = Number(monto) || 0;
    mov.pago = Number(pago) || 0;
    mov.fecha = fecha;
    mov.fecha_vencimiento = fecha_vencimiento || null;
    mov.campos_extra = campos_extra || {};
    // Percepciones/retenciones: solo se actualizan si vienen en el payload (no pisar con 0).
    if (percepcion_iva !== undefined) mov.percepcion_iva = Number(percepcion_iva) || 0;
    if (ingresos_brutos !== undefined) mov.ingresos_brutos = Number(ingresos_brutos) || 0;
    if (tipo) mov.tipo = tipo;
    if (concepto !== undefined) mov.concepto = concepto;
    if (metodo_pago !== undefined) mov.metodo_pago = normalizarMetodoPago(metodo_pago);
    if (documento !== undefined) {
      mov.documento = mov.tipo === 'factura' ? documento || 'factura' : null;
    }
    // En un subrubro DEUDA no existe el remito (misma regla que en el alta).
    if (mov.documento === 'remito') {
      const subDoc = await Subrubro.findById(mov.subrubro_id).lean();
      if (subDoc?.tipo_subrubro === 'deuda') mov.documento = 'factura';
    }
    const esRemito = mov.tipo === 'factura' && mov.documento === 'remito';
    // Remito: sin percepciones y siempre en efectivo (no editable).
    if (esRemito) {
      mov.percepcion_iva = 0;
      mov.ingresos_brutos = 0;
      mov.metodo_pago = 'efectivo';
    }
    // Banco: solo en un pago por transferencia. Sin banco pedido se conserva el que
    // tenía (o el predeterminado si no tenía); mantener uno ya desactivado se permite.
    if (mov.tipo === 'pago' && mov.metodo_pago === 'transferencia') {
      const pedido = banco_id !== undefined && banco_id !== null && banco_id !== '' ? Number(banco_id) : (mov.banco_id ?? null);
      mov.banco_id = await resolverBanco('transferencia', pedido, { exigirActivo: pedido !== mov.banco_id, subrubroId: mov.subrubro_id });
    } else {
      mov.banco_id = null;
    }
    await mov.save();
    await recalcularPagos(mov.subrubro_id);
    // Mantener en sync el gasto de Caja del Día solo si el movimiento es o fue un
    // remito: crear/actualizar si lo es, o eliminar el gasto auto-generado si dejó
    // de serlo. Para una factura normal no se toca nada (ni vencimientos ni gastos
    // manuales enlazados).
    if (esRemito || eraRemito) {
      // syncCajaRemito refleja el SALDO y, si el remito quedó saldado (saldo 0, p. ej.
      // pagado con un pago del subrubro), borra el ítem pendiente en vez de re-generarlo.
      // Así editar un remito ya pagado no lo revive en la Caja como pendiente.
      const sub = await Subrubro.findById(mov.subrubro_id).lean();
      await syncCajaRemito(mov, sub, esRemito);
    }
    // Un pago que vino de la Caja no lleva espejo: ya tiene su propio ítem allá. Pero
    // si ese ítem desapareció, el pago quedaba invisible para la Caja de forma
    // permanente — editarlo no lo revivía, porque esta rama se salteaba por tener
    // caja_mov_id. Comprobar que el ítem exista convierte la edición en la vía de
    // recuperación: si se perdió, el pago se re-espeja como uno del subrubro.
    let cajaHuerfano = false;
    if (veniaDeCaja && mov.tipo === 'pago') {
      cajaHuerfano = !(await CajaMovimiento.exists({ _id: Number(mov.caja_mov_id) }));
    }
    // Mantener en sync el espejo de Caja de un pago del subrubro: actualizar si sigue
    // siendo pago, o borrarlo si dejó de serlo.
    if ((!veniaDeCaja || cajaHuerfano) && (mov.tipo === 'pago' || eraPago)) {
      const subP = await Subrubro.findById(mov.subrubro_id).lean();
      await syncCajaPago(mov, subP, mov.tipo === 'pago');
    }
    // Pago nacido en la Caja cuyo ítem sigue vivo: el ítem acompaña la edición.
    if (veniaDeCaja && !cajaHuerfano) await syncItemDePagoCaja(mov);
    return withId(mov.toObject());
  },

  async deleteMovimiento(id) {
    const mov = await Movimiento.findById(Number(id));
    if (!mov) return;
    const subrubroId = mov.subrubro_id;
    if (mov.tipo === 'pago' || mov.tipo === 'nota_credito') {
      await Movimiento.deleteMany({ _ajuste_pago_id: Number(id) });
    }
    // Sync inverso: si este pago vino de una confirmación en Caja, ese ítem vuelve a
    // pendiente con el mismo criterio que "revertir" (reabrirItemCaja, más abajo,
    // cuando el pago ya no existe): se borra también la NC de descuento que generó
    // la confirmación. Antes solo se desconfirmaba: la NC quedaba viva y el ítem con
    // el descuento viejo, y al reconfirmar se pagaba de más.
    // Incluye, como defensa, cualquier otro ítem que apunte a este pago aunque el
    // caja_mov_id del pago haya quedado suelto. Se reabren recién después de borrar el
    // pago (necesitan el saldo nuevo) y siempre vía reabrirItemCaja, que primero
    // funde el pendiente del resto de un pago parcial: desconfirmarlos a mano chocaba
    // con el índice de un solo pendiente por factura.
    const itemsAReabrir = [];
    if (mov.tipo === 'pago') {
      const items = await CajaMovimiento.find({ pago_mov_id: Number(id), origen: { $ne: 'subrubro' } }).lean();
      for (const item of items) {
        itemsAReabrir.push(item._id);
        if (item.nc_mov_id != null) await Movimiento.deleteOne({ _id: Number(item.nc_mov_id) });
      }
    }
    // Se borra a mano la NC de descuento: el pago que la acompaña queda y el ítem
    // de Caja deja de mostrar un descuento que ya no existe. El saldo que la NC
    // cubría vuelve a la factura y el auto-sync lo muestra como pendiente.
    if (mov.caja_mov_id && mov.tipo === 'nota_credito') {
      await CajaMovimiento.updateOne(
        { _id: Number(mov.caja_mov_id), nc_mov_id: Number(id) },
        { $set: { nc_mov_id: null, descuento: 0, descuento_pct: null, monto_bruto: null } }
      );
    }
    // Espejo de Caja de un pago del subrubro (sincronización Subrubro → Caja): se
    // borra junto con el pago (no queda como gasto pendiente desligado).
    if (mov.tipo === 'pago') {
      await CajaMovimiento.deleteMany({ pago_mov_id: Number(id), origen: 'subrubro' });
    }
    // Si era una factura, eliminar el ítem de caja auto-sincronizado pendiente que
    // la representaba (apunta a ella por movimiento_id). Sin esto, el vencimiento
    // borrado seguiría arrastrándose en la Caja del Día día a día.
    if (mov.tipo === 'factura') {
      if (mov.documento === 'remito') {
        await borrarCajaRemito(Number(id));
      } else {
        await CajaMovimiento.deleteMany({ movimiento_id: Number(id), confirmado: false });
      }
    }
    await Movimiento.findByIdAndDelete(Number(id));
    await recalcularPagos(subrubroId);
    for (const cajaId of itemsAReabrir) await reabrirItemCaja(cajaId);
  },

  reabrirItemCaja,
  saldoFactura,

  async clearMovimientos(subrubroId) {
    const iid = Number(subrubroId);
    const sub = await Subrubro.findById(iid);
    if (!sub) throw errorNoEncontrado('Subrubro no encontrado');
    await limpiarReferencias({ subIds: [iid], soloMovimientos: true });
    // Vaciar una sumatoria borra sus cargas pero conserva sus conceptos.
    const sumatorias = await limpiarSumatorias([iid]);
    const { deletedCount } = await Movimiento.deleteMany({ subrubro_id: iid });
    return { deleted: deletedCount + sumatorias };
  },

  async clearAllMovimientos(rubroId) {
    const rid = Number(rubroId);
    const subs = await Subrubro.find({ rubro_id: rid }, { _id: 1 }).lean();
    const subIds = subs.map(s => s._id);
    await limpiarReferencias({ subIds, soloMovimientos: true });
    const sumatorias = await limpiarSumatorias(subIds);
    const { deletedCount } = await Movimiento.deleteMany({ subrubro_id: { $in: subIds } });
    // Barrido de huérfanos: movimientos cuyo subrubro fue borrado y quedaron sueltos
    // (importaciones viejas que no cascadeaban). Evita que "Vaciar todo" deje datos.
    const allSubIds = (await Subrubro.find({}, { _id: 1 }).lean()).map(s => s._id);
    const { deletedCount: huerfanos } = await Movimiento.deleteMany({ subrubro_id: { $nin: allSubIds } });
    return { deleted: deletedCount + huerfanos + sumatorias };
  },

  async crearPagoVinculado(
    subrubroId,
    {
      fecha,
      monto_pago,
      tipo = 'pago',
      facturas_vinculadas_ids = [],
      campos_extra = {},
      metodo_pago = null,
      banco_id = null,
      caja_mov_id = null,
      percepcion_iva = 0,
      ingresos_brutos = 0,
      idempotency_key = null,
    }
  ) {
    const sub = await Subrubro.findById(Number(subrubroId));
    if (!sub) throw errorNoEncontrado('Subrubro no encontrado');
    if (sub.tipo_subrubro === 'sumatoria') throw errorSubrubroSumatoria(sub);
    // Guarda de idempotencia (mismo criterio que createMovimiento).
    if (idempotency_key) {
      const existente = await findMovByIdemKey(idempotency_key);
      if (existente) {
        logger.warn(
          { idempotency_key, movimiento_id: existente._id, subrubro_id: existente.subrubro_id },
          'Alta de pago vinculado duplicada evitada (idempotency_key)'
        );
        return withId(existente);
      }
    }
    if (!['pago', 'nota_credito'].includes(tipo)) throw errorValidacion(`Tipo inválido para un pago vinculado: ${tipo}`);
    validarMovimiento({ fecha, pago: monto_pago });
    if (!(Number(monto_pago) > 0)) throw errorValidacion('El monto debe ser mayor a 0');
    const idsNum = facturas_vinculadas_ids.map(Number);
    const metodo = tipo === 'pago' ? normalizarMetodoPago(metodo_pago) : null;
    const bancoFinal = tipo === 'pago' ? await resolverBanco(metodo, banco_id, { subrubroId }) : null;

    // Saldos ANTES de aplicar este pago/NC: validan el monto de la NC (nunca mayor
    // al saldo pendiente de la factura vinculada) y alimentan el detalle de
    // aplicación saldo_anterior → saldo_posterior para la auditoría.
    let saldosAntes = null;
    if (idsNum.length) {
      const movsPrev = await Movimiento.find({ subrubro_id: Number(subrubroId) }).lean();
      saldosAntes = computeSaldosFacturas(movsPrev);
      if (tipo === 'nota_credito') validarSaldoNC(saldosAntes, idsNum, monto_pago);
    }

    // Con el modelo de saldo por factura, un pago/NC parcial deja la factura con
    // saldo pendiente; NO se genera un "ajuste" por la diferencia (eso saldaría la
    // factura por error y descuadraría el total del subrubro).
    const id = await Counter.next('movimientos');
    try {
      await Movimiento.create({
        _id: id,
        subrubro_id: Number(subrubroId),
        fecha,
        monto: 0,
        pago: Number(monto_pago),
        tipo,
        facturas_vinculadas_ids: idsNum,
        pagado: false,
        fecha_vencimiento: null,
        campos_extra: campos_extra || {},
        concepto: '',
        metodo_pago: metodo,
        banco_id: bancoFinal,
        // Percepciones: solo la NC las lleva (el pago no). No suman al monto.
        percepcion_iva: tipo === 'nota_credito' ? Number(percepcion_iva) || 0 : 0,
        ingresos_brutos: tipo === 'nota_credito' ? Number(ingresos_brutos) || 0 : 0,
        caja_mov_id: caja_mov_id != null ? Number(caja_mov_id) : null,
        idempotency_key: idempotency_key ? String(idempotency_key) : null,
        _ajuste_pago_id: null,
        created_at: now(),
      });
    } catch (err) {
      if (err.code === 11000 && idempotency_key) {
        const existente = await findMovByIdemKey(idempotency_key);
        if (existente) {
          logger.warn({ idempotency_key, movimiento_id: existente._id }, 'Alta de pago vinculado duplicada evitada por índice único (carrera)');
          return withId(existente);
        }
      }
      throw err;
    }

    await recalcularPagos(subrubroId);
    // Pago vinculado registrado desde el Subrubro → espejo en la Caja del Día
    // (Subrubro → Caja). Solo si no vino de la Caja (caja_mov_id null).
    if (tipo === 'pago' && caja_mov_id == null) {
      await syncCajaPago({ _id: id, fecha, pago: Number(monto_pago) || 0, metodo_pago: metodo, banco_id: bancoFinal, subrubro_id: subrubroId }, sub, true);
    }
    const creado = withId(await Movimiento.findById(id).lean());
    // Detalle de aplicación por factura (queda en Audit vía la respuesta).
    if (saldosAntes) {
      const movsPost = await Movimiento.find({ subrubro_id: Number(subrubroId) }).lean();
      creado.aplicaciones = armarAplicaciones(idsNum, saldosAntes, movsPost);
    }
    return creado;
  },

  async actualizarPagoVinculado(
    movId,
    { fecha, monto_pago, facturas_vinculadas_ids = [], campos_extra = {}, metodo_pago, banco_id, percepcion_iva, ingresos_brutos }
  ) {
    const mov = await Movimiento.findById(Number(movId));
    if (!mov) throw errorNoEncontrado('Movimiento no encontrado');
    validarMovimiento({ fecha, pago: monto_pago });
    if (!(Number(monto_pago) > 0)) throw errorValidacion('El monto debe ser mayor a 0');
    await Movimiento.deleteMany({ _ajuste_pago_id: Number(movId) });

    const idsNum = facturas_vinculadas_ids.map(Number);

    // Saldos previos reales (para auditoría) y saldos SIN este movimiento (para
    // validar el nuevo monto de una NC: su aplicación anterior se reemplaza).
    let saldosAntes = null;
    if (idsNum.length) {
      const movsPrev = await Movimiento.find({ subrubro_id: mov.subrubro_id }).lean();
      saldosAntes = computeSaldosFacturas(movsPrev);
      if (mov.tipo === 'nota_credito') {
        const saldosSinEste = computeSaldosFacturas(movsPrev.filter(m => m._id !== Number(movId)));
        validarSaldoNC(saldosSinEste, idsNum, monto_pago);
      }
    }

    mov.fecha = fecha;
    mov.pago = Number(monto_pago);
    mov.facturas_vinculadas_ids = idsNum;
    mov.campos_extra = campos_extra || {};
    if (metodo_pago !== undefined && mov.tipo === 'pago') {
      mov.metodo_pago = normalizarMetodoPago(metodo_pago);
    }
    if (mov.tipo === 'pago' && mov.metodo_pago === 'transferencia') {
      const pedido = banco_id !== undefined && banco_id !== null && banco_id !== '' ? Number(banco_id) : (mov.banco_id ?? null);
      mov.banco_id = await resolverBanco('transferencia', pedido, { exigirActivo: pedido !== mov.banco_id, subrubroId: mov.subrubro_id });
    } else {
      mov.banco_id = null;
    }
    // Percepciones: solo se tocan si vienen en el payload (y solo tienen sentido en NC).
    if (percepcion_iva !== undefined) mov.percepcion_iva = mov.tipo === 'nota_credito' ? Number(percepcion_iva) || 0 : 0;
    if (ingresos_brutos !== undefined) mov.ingresos_brutos = mov.tipo === 'nota_credito' ? Number(ingresos_brutos) || 0 : 0;
    await mov.save();

    // Sin ajuste por diferencia: el saldo pendiente vive en la factura (modelo de
    // saldo). El deleteMany de arriba limpia ajustes viejos de pagos previos.
    await recalcularPagos(mov.subrubro_id);
    // Mantener el espejo de Caja en sync (fecha/monto/método) si es un pago del
    // subrubro. No aplica a pagos originados en la Caja.
    if (mov.caja_mov_id == null && mov.tipo === 'pago') {
      const subP = await Subrubro.findById(mov.subrubro_id).lean();
      await syncCajaPago(mov, subP, true);
    }
    // Pago nacido en la Caja: su ítem toma la fecha, el monto y el método nuevos.
    await syncItemDePagoCaja(mov);
    const actualizado = withId(mov.toObject());
    // Detalle de aplicación por factura (queda en Audit vía la respuesta).
    if (saldosAntes) {
      const movsPost = await Movimiento.find({ subrubro_id: mov.subrubro_id }).lean();
      actualizado.aplicaciones = armarAplicaciones(idsNum, saldosAntes, movsPost);
    }
    return actualizado;
  },

  async getSaldoTotal(subrubroId) {
    const sub = await Subrubro.findById(Number(subrubroId)).lean();
    if (!sub) return null;
    const campos = await Campo.find({ rubro_id: sub.rubro_id }).lean();
    const camposSuma = new Set(campos.filter(c => c.tipo === 'suma').map(c => c.nombre));
    const camposResta = new Set(campos.filter(c => c.tipo === 'resta').map(c => c.nombre));
    const movs = await Movimiento.find({ subrubro_id: Number(subrubroId) }).lean();
    let saldo = sub.monto_base || 0;
    for (const m of movs) {
      saldo += m.monto || 0;
      saldo -= m.pago || 0;
      for (const [k, v] of Object.entries(m.campos_extra || {})) {
        const n = Number(v);
        if (!isNaN(n) && n !== 0) {
          if (camposSuma.has(k)) saldo += n;
          if (camposResta.has(k)) saldo -= n;
        }
      }
    }
    return saldo;
  },

  // Saldo acumulado de todos los movimientos ANTERIORES a `corte` (fecha ISO
  // 'YYYY-MM-DD'). Es el punto de partida del total corrido de la vista: el
  // primer día del mes seleccionado, o el inicio del rango elegido.
  async getSaldoAnterior(subrubroId, corte) {
    const sub = await Subrubro.findById(Number(subrubroId)).lean();
    if (!sub) return 0;
    const campos = await Campo.find({ rubro_id: sub.rubro_id }).lean();
    const camposSuma = new Set(campos.filter(c => c.tipo === 'suma').map(c => c.nombre));
    const camposResta = new Set(campos.filter(c => c.tipo === 'resta').map(c => c.nombre));
    // Los movimientos sin fecha no matchean $lt, así que quedan fuera del
    // acumulado previo — igual que quedan fuera del período mostrado.
    const movs = await Movimiento.find({
      subrubro_id: Number(subrubroId),
      fecha: { $lt: corte },
    }).lean();
    let saldo = sub.monto_base || 0;
    for (const m of movs) {
      saldo += m.monto || 0;
      saldo -= m.pago || 0;
      for (const [k, v] of Object.entries(m.campos_extra || {})) {
        const n = Number(v);
        if (!isNaN(n) && n !== 0) {
          if (camposSuma.has(k)) saldo += n;
          if (camposResta.has(k)) saldo -= n;
        }
      }
    }
    return saldo;
  },

  // `tipoSubrubro` filtra por el tipo del subrubro dueño de la factura:
  //   'factura' (default) → boletas a PAGAR a proveedores (excluye deudas a cobrar,
  //               así no aparecen como "facturas vencidas" en dashboard/alertas/caja).
  //   'deuda'   → deudas a COBRAR próximas a vencer (informativas).
  async getVencimientos(diasAdelante = 30, tipoSubrubro = 'factura') {
    // Días calendario entre hoy (Argentina) y el vencimiento, en UTC puro: son
    // fechas sin hora, así que no hay corrimiento de zona.
    const hoyMs = Date.parse(`${hoy()}T00:00:00Z`);
    let candidatas = await Movimiento.find({ fecha_vencimiento: { $exists: true, $ne: null }, tipo: 'factura', pagado: { $ne: true } }).lean();
    if (candidatas.length === 0) return [];

    // Filtro por tipo de subrubro (los legacy sin campo cuentan como 'factura').
    const subsTipo = await Subrubro.find({ _id: { $in: [...new Set(candidatas.map(m => m.subrubro_id))] } }, { tipo_subrubro: 1 }).lean();
    const tipoDe = new Map(subsTipo.map(s => [s._id, s.tipo_subrubro || 'factura']));
    candidatas = candidatas.filter(m => (tipoDe.get(m.subrubro_id) || 'factura') === tipoSubrubro);
    if (candidatas.length === 0) return [];

    const subIds = [...new Set(candidatas.map(m => m.subrubro_id))];
    // Para cada subrubro necesitamos TODOS sus movimientos (facturas + pagos + NC),
    // no solo las facturas por vencer, porque el saldo real de una factura sale de
    // descontarle los pagos y notas de crédito (vinculados o aplicados FIFO).
    // Solo los campos del cálculo de saldo (sin campos_extra ni metadatos).
    const movsSub = await Movimiento.find(
      { subrubro_id: { $in: subIds } },
      { subrubro_id: 1, tipo: 1, fecha: 1, monto: 1, pago: 1, facturas_vinculadas_ids: 1 }
    ).lean();
    const porSub = new Map();
    for (const m of movsSub) {
      if (!porSub.has(m.subrubro_id)) porSub.set(m.subrubro_id, []);
      porSub.get(m.subrubro_id).push(m);
    }
    const saldosPorSub = new Map(); // subId -> Map(facturaId -> saldo)
    for (const [sid, lista] of porSub) saldosPorSub.set(sid, computeSaldosFacturas(lista));

    const subs = await Subrubro.find({ _id: { $in: subIds } }).lean();
    const rubroIds = [...new Set(subs.map(s => s.rubro_id))];
    const rubros = await Rubro.find({ _id: { $in: rubroIds } }).lean();
    const subMap = Object.fromEntries(subs.map(s => [s._id, { ...s, id: s._id }]));
    const rubroMap = Object.fromEntries(rubros.map(r => [r._id, { ...r, id: r._id }]));
    return (
      candidatas
        .map(m => {
          const diasRestantes = Math.round((Date.parse(`${m.fecha_vencimiento}T00:00:00Z`) - hoyMs) / 86400000);
          const sub = subMap[m.subrubro_id];
          const rubro = sub ? rubroMap[sub.rubro_id] : null;
          const saldoCalc = saldosPorSub.get(m.subrubro_id)?.get(m._id);
          // Saldo pendiente real. Si por algún motivo no se pudo calcular, cae al monto.
          const saldo = saldoCalc == null ? r2(m.monto) : saldoCalc;
          // `monto` se expone como el saldo pendiente porque es lo que todos los
          // consumidores (dashboard, panel, email) muestran como "lo que se debe".
          // El monto original de la factura queda en `monto_original`.
          return { ...m, id: m._id, subrubro: sub, rubro, dias_restantes: diasRestantes, saldo, monto: saldo, monto_original: m.monto };
        })
        .filter(m => m.dias_restantes <= diasAdelante)
        // Una NC o pagos que cubren todo dejan saldo 0: ya no es un vencimiento pendiente.
        .filter(m => (m.saldo || 0) > 0.005)
        .sort((a, b) => a.fecha_vencimiento.localeCompare(b.fecha_vencimiento))
    );
  },

  async findOrCreateSubrubroForImport(rubroId, nombre) {
    const n = nombre.trim();
    let sub = await Subrubro.findOne({ rubro_id: Number(rubroId), nombre: { $regex: new RegExp(`^${escaparRegex(n)}$`, 'i') } }).lean();
    if (!sub) {
      const id = await Counter.next('subrubros');
      sub = await Subrubro.create({ _id: id, rubro_id: Number(rubroId), nombre: n, monto_base: 0, created_at: now() });
      sub = sub.toObject();
    }
    return sub;
  },

  async getMovsForDedup(subrubroId) {
    const movs = await Movimiento.find({ subrubro_id: Number(subrubroId) }, { fecha: 1, monto: 1, pago: 1, tipo: 1, campos_extra: 1 }).lean();
    const nros = new Set(movs.map(m => extraerNroFactura(m.campos_extra)).filter(Boolean));
    const fechaMontos = new Set(movs.filter(m => m.fecha && m.tipo !== 'pago').map(m => `${m.fecha}|${m.monto}`));
    const pagosFechaMonto = new Set(movs.filter(m => m.fecha && (m.pago || 0) > 0).map(m => `${m.fecha}|${m.pago}`));
    return { nros, fechaMontos, pagosFechaMonto };
  },

  async bulkInsertMovimientos(movsList) {
    if (movsList.length === 0) return;
    const startId = await Counter.nextBatch('movimientos', movsList.length);
    const docs = movsList.map((m, i) => ({ ...m, _id: startId + i, created_at: now() }));
    await Movimiento.insertMany(docs);
  },

  async recalcularPagosSub(subrubroId) {
    await recalcularPagos(subrubroId);
  },

  async recalcularPagosMultiple(subrubroIds) {
    for (const id of subrubroIds) await recalcularPagos(id);
  },

  async searchMovimientos(q, limit = 25) {
    const query = String(q).trim();
    if (query.length < 2) return [];
    const re = { $regex: escaparRegex(query), $options: 'i' };
    const matchingSubs = await Subrubro.find({ nombre: re }, { _id: 1 }).lean();
    const matchingSubIds = matchingSubs.map(s => s._id);
    const camposExtra = [
      'nro_factura',
      'descripcion',
      'razon_social',
      'proveedor',
      'detalle',
      'numero',
      'factura',
      'numero_factura',
      'importe',
      'referencia',
      'concepto_extra',
    ];
    const movs = await Movimiento.find({
      $or: [{ concepto: re }, { subrubro_id: { $in: matchingSubIds } }, ...camposExtra.map(k => ({ [`campos_extra.${k}`]: re }))],
    })
      .sort({ fecha: -1 })
      .limit(Math.min(Number(limit), 50))
      .lean();
    if (movs.length === 0) return [];
    const subIds = [...new Set(movs.map(m => m.subrubro_id))];
    const subs = await Subrubro.find({ _id: { $in: subIds } }).lean();
    const rubroIds = [...new Set(subs.map(s => s.rubro_id))];
    const rubros = await Rubro.find({ _id: { $in: rubroIds } }).lean();
    const subMap = Object.fromEntries(subs.map(s => [s._id, { ...s, id: s._id }]));
    const rubroMap = Object.fromEntries(rubros.map(r => [r._id, { ...r, id: r._id }]));
    return movs.map(m => ({
      ...m,
      id: m._id,
      subrubro: subMap[m.subrubro_id] || null,
      rubro: subMap[m.subrubro_id] ? rubroMap[subMap[m.subrubro_id].rubro_id] || null : null,
    }));
  },

  // Deuda total acumulada de toda la app = suma de los saldos pendientes de todas
  // las facturas. computeSaldosFacturas se aplica por subrubro (la imputación FIFO
  // y las vinculaciones son por subrubro), y se suman los saldos de cada uno.
  // Excluye los subrubros de tipo 'deuda': eso es plata a COBRAR, no deuda propia.
  async getDeudaTotal() {
    const subsDeuda = await Subrubro.find({ tipo_subrubro: 'deuda' }, { _id: 1 }).lean();
    const excluidos = new Set(subsDeuda.map(s => s._id));
    const movs = await Movimiento.find({}, { subrubro_id: 1, fecha: 1, monto: 1, pago: 1, tipo: 1, facturas_vinculadas_ids: 1 }).lean();
    const porSub = new Map();
    for (const m of movs) {
      if (excluidos.has(m.subrubro_id)) continue;
      if (!porSub.has(m.subrubro_id)) porSub.set(m.subrubro_id, []);
      porSub.get(m.subrubro_id).push(m);
    }
    let deuda = 0;
    for (const lista of porSub.values()) {
      for (const s of computeSaldosFacturas(lista).values()) deuda += s;
    }
    return r2(deuda);
  },

  // Resumen de DEUDAS POR COBRAR (subrubros tipo 'deuda'): total pendiente,
  // cantidad de deudas abiertas y detalle por subrubro con su próximo vencimiento.
  // Alimenta la card del dashboard.
  async getDeudasPorCobrar() {
    const subs = await Subrubro.find({ tipo_subrubro: 'deuda' }).lean();
    if (subs.length === 0) return { total: 0, cantidad: 0, subrubros: [] };
    const subIds = subs.map(s => s._id);
    const movs = await Movimiento.find({ subrubro_id: { $in: subIds } }).lean();
    const porSub = new Map(subIds.map(id => [id, []]));
    for (const m of movs) porSub.get(m.subrubro_id)?.push(m);

    const rubros = await Rubro.find({ _id: { $in: [...new Set(subs.map(s => s.rubro_id))] } }).lean();
    const rubroMap = Object.fromEntries(rubros.map(r => [r._id, { ...r, id: r._id }]));

    let total = 0,
      cantidad = 0;
    const detalle = subs
      .map(s => {
        const lista = porSub.get(s._id) || [];
        const saldos = computeSaldosFacturas(lista);
        let pendiente = 0,
          abiertas = 0,
          prox = null;
        for (const m of lista) {
          if (m.tipo !== 'factura') continue;
          const sal = saldos.get(m._id) ?? (m.monto || 0);
          if (sal <= 0.005) continue;
          pendiente += sal;
          abiertas++;
          if (m.fecha_vencimiento && (!prox || m.fecha_vencimiento < prox)) prox = m.fecha_vencimiento;
        }
        total += pendiente;
        cantidad += abiertas;
        return {
          id: s._id,
          nombre: s.nombre,
          rubro: rubroMap[s.rubro_id] || null,
          saldo: r2(pendiente),
          deudas_abiertas: abiertas,
          proximo_vencimiento: prox,
        };
      })
      .filter(d => d.saldo > 0.005)
      .sort((a, b) => b.saldo - a.saldo);

    return { total: r2(total), cantidad, subrubros: detalle };
  },

  // Tendencia mensual para los subrubros indicados. Por cada mes con actividad
  // devuelve: facturado del mes, pagado del mes y la DEUDA = suma de los saldos
  // pendientes de todas las facturas al cierre de ese mes (incluye el arrastre de
  // meses anteriores). La deuda se calcula con computeSaldosFacturas, así que un
  // sobrepago o una NC nunca deja una factura en negativo ni netea contra otras.
  async getTendenciaDeuda(subIds, meses) {
    const ids = subIds.map(Number);
    const movs = await Movimiento.find({ subrubro_id: { $in: ids } }).lean();

    // Meses con al menos un movimiento fechado, ordenados ascendentemente.
    const conFecha = movs.filter(m => typeof m.fecha === 'string' && m.fecha);
    const mesesOrden = [...new Set(conFecha.map(m => m.fecha.slice(0, 7)))].sort();
    const mesesMostrar = mesesOrden.slice(-Math.max(1, meses));

    return mesesMostrar.map(mes => {
      let facturado = 0,
        pagado = 0;
      for (const m of conFecha) {
        if (m.fecha.slice(0, 7) !== mes) continue;
        if (m.tipo === 'factura') facturado += m.monto || 0;
        pagado += m.pago || 0;
      }
      // Saldos pendientes considerando toda la historia hasta el cierre del mes.
      const hasta = conFecha.filter(m => m.fecha.slice(0, 7) <= mes);
      let deuda = 0;
      for (const s of computeSaldosFacturas(hasta).values()) deuda += s;
      return { mes, facturado: r2(facturado), pagado: r2(pagado), diferencia: r2(deuda) };
    });
  },

  async getComparacionSubrubros(rubroId) {
    const subs = await Subrubro.find({ rubro_id: Number(rubroId) }).lean();
    if (subs.length === 0) return [];
    const subIds = subs.map(s => s._id);
    // Cargamos todos los movimientos del rubro una vez para poder calcular, además
    // de los totales, el próximo vencimiento (con su saldo real) y el método de pago
    // habitual por subrubro.
    const movs = await Movimiento.find({ subrubro_id: { $in: subIds } }).lean();
    const porSub = new Map(subIds.map(id => [id, []]));
    for (const m of movs) porSub.get(m.subrubro_id)?.push(m);

    const hoyStr = hoy();

    // Subrubros sumatoria: no tienen saldo; la tarjeta muestra el total del mes.
    const sumIds = subs.filter(s => s.tipo_subrubro === 'sumatoria').map(s => s._id);
    const mesHoy = hoyStr.slice(0, 7);
    const totalesSum = sumIds.length
      ? new Map(
          (
            await MovimientoSumatoria.aggregate([
              { $match: { subrubro_id: { $in: sumIds }, fecha: { $gte: `${mesHoy}-01`, $lte: `${mesHoy}-31` } } },
              { $group: { _id: '$subrubro_id', ...GRUPO_TOTAL } },
            ])
          ).map(g => [g._id, totalR2(g)])
        )
      : new Map();

    return subs
      .map(s => {
        if (s.tipo_subrubro === 'sumatoria') {
          const t = totalesSum.get(s._id) || { total: 0, cantidad: 0 };
          return {
            id: s._id,
            nombre: s.nombre,
            icon: s.icon || null,
            tipo_subrubro: 'sumatoria',
            facturado: 0,
            pagado: 0,
            pendiente: 0,
            saldo: 0,
            diferencia: 0,
            proximo_vencimiento: null,
            importe_proximo_vencimiento: null,
            vencido: false,
            metodo_habitual: null,
            total_mes: t.total,
            cantidad_mes: t.cantidad,
          };
        }
        const lista = porSub.get(s._id) || [];
        const facturado = lista.reduce((a, m) => a + (m.tipo === 'factura' ? m.monto || 0 : 0), 0);
        const pagado = lista.reduce((a, m) => a + (m.pago || 0), 0);

        // Saldo pendiente real por factura (descuenta pagos y NC vinculados/FIFO).
        const saldos = computeSaldosFacturas(lista);

        // Deuda = suma de saldos pendientes (no facturado − pagado: así un sobrepago
        // o una NC no deja una factura en negativo ni netea contra otras).
        const pendiente = r2([...saldos.values()].reduce((a, v) => a + v, 0));
        const saldo = (s.monto_base || 0) + pendiente;

        // Próxima factura a vencer: impaga, con fecha_vencimiento definida y saldo > 0,
        // la de vencimiento más cercano (incluye vencidas: lo más urgente primero).
        let prox = null;
        for (const m of lista) {
          if (m.tipo !== 'factura' || m.pagado === true) continue;
          if (!m.fecha_vencimiento) continue;
          const sal = saldos.get(m._id) ?? (m.monto || 0);
          if (sal <= 0.005) continue;
          if (!prox || m.fecha_vencimiento < prox.fecha) prox = { fecha: m.fecha_vencimiento, importe: r2(sal) };
        }

        // Forma de pago habitual: método más frecuente entre los pagos que lo registran.
        const cont = {};
        for (const m of lista) {
          if ((m.pago || 0) > 0 && m.metodo_pago) cont[m.metodo_pago] = (cont[m.metodo_pago] || 0) + 1;
        }
        let metodo_habitual = null,
          max = 0;
        for (const [k, v] of Object.entries(cont))
          if (v > max) {
            max = v;
            metodo_habitual = k;
          }

        return {
          id: s._id,
          nombre: s.nombre,
          icon: s.icon || null,
          facturado,
          pagado,
          pendiente,
          saldo,
          diferencia: pendiente,
          proximo_vencimiento: prox?.fecha ?? null,
          importe_proximo_vencimiento: prox?.importe ?? null,
          vencido: prox ? prox.fecha < hoyStr : false,
          metodo_habitual,
          tipo_subrubro: s.tipo_subrubro || 'factura',
        };
      })
      .sort((a, b) => b.saldo - a.saldo);
  },

  // Análisis mes-a-mes de los subrubros de un rubro. Para el mes objetivo
  // `mes` (YYYY-MM) devuelve, por subrubro: saldo (deuda acumulada) al cierre del
  // mes anterior y del mes actual, facturado/pagado del mes, diferencia, % de cambio
  // y tendencia. `subrubroId` opcional restringe a un solo subrubro.
  async getSubrubrosMensual(rubroId, mes, subrubroId = null) {
    const filtro = { rubro_id: Number(rubroId), tipo_subrubro: { $ne: 'sumatoria' } };
    if (subrubroId) filtro._id = Number(subrubroId);
    const subs = await Subrubro.find(filtro).lean();
    if (subs.length === 0) return { mes, mesAnterior: prevMes(mes), subrubros: [] };

    const subIds = subs.map(s => s._id);
    const movs = await Movimiento.find({ subrubro_id: { $in: subIds } }).lean();
    const porSub = new Map(subIds.map(id => [id, []]));
    for (const m of movs) {
      if (typeof m.fecha === 'string' && m.fecha) porSub.get(m.subrubro_id)?.push(m);
    }

    const mesAnterior = prevMes(mes);
    const saldoHasta = (lista, mesTope) => {
      const hasta = lista.filter(m => m.fecha.slice(0, 7) <= mesTope);
      let d = 0;
      for (const s of computeSaldosFacturas(hasta).values()) d += s;
      return r2(d);
    };

    const subrubros = subs
      .map(s => {
        const lista = porSub.get(s._id) || [];
        const saldoActual = (s.monto_base || 0) + saldoHasta(lista, mes);
        const saldoAnterior = (s.monto_base || 0) + saldoHasta(lista, mesAnterior);
        let facturadoMes = 0,
          pagadoMes = 0;
        for (const m of lista) {
          if (m.fecha.slice(0, 7) !== mes) continue;
          if (m.tipo === 'factura') facturadoMes += m.monto || 0;
          pagadoMes += m.pago || 0;
        }
        const diferencia = r2(saldoActual - saldoAnterior);
        const pctCambio = saldoAnterior !== 0 ? r2((diferencia / Math.abs(saldoAnterior)) * 100) : null;
        const tendencia = Math.abs(diferencia) < 0.01 ? 'igual' : diferencia > 0 ? 'sube' : 'baja';
        return {
          id: s._id,
          nombre: s.nombre,
          saldoAnterior,
          saldoActual,
          facturadoMes: r2(facturadoMes),
          pagadoMes: r2(pagadoMes),
          diferencia,
          pctCambio,
          tendencia,
        };
      })
      .sort((a, b) => b.saldoActual - a.saldoActual);

    return { mes, mesAnterior, subrubros };
  },

  async getBancos() {
    const bancos = await Banco.find().sort({ orden: 1, _id: 1 }).lean();
    const usos = await Promise.all(bancos.map(b => usosBanco(b._id)));
    return bancos.map((b, i) => ({ ...withId(b), cantidad_usos: usos[i] }));
  },

  async createBanco({ nombre, alias = '', color, es_predeterminado = false } = {}) {
    const limpio = String(nombre || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!limpio) throw errorValidacion('Ingresá el nombre del banco');
    if (limpio.length > 60) throw errorValidacion('El nombre no puede superar 60 caracteres');
    const dup = await Banco.findOne({ nombre: { $regex: new RegExp(`^${escaparRegex(limpio)}$`, 'i') } }).lean();
    if (dup) throw errorConflicto(`Ya existe el banco "${dup.nombre}"`);
    // El primero (o el primero activo) queda como predeterminado.
    const hayPred = await Banco.exists({ es_predeterminado: true, activo: true });
    const pred = Boolean(es_predeterminado) || !hayPred;
    if (pred) await Banco.updateMany({}, { $set: { es_predeterminado: false } });
    const ultimo = await Banco.findOne().sort({ orden: -1 }).lean();
    const id = await Counter.next('bancos');
    await Banco.create({
      _id: id,
      nombre: limpio,
      alias: String(alias || '')
        .trim()
        .slice(0, 20),
      color: color || '#2563eb',
      es_predeterminado: pred,
      activo: true,
      orden: (ultimo?.orden ?? -1) + 1,
      created_at: now(),
    });
    return { ...withId(await Banco.findById(id).lean()), cantidad_usos: 0 };
  },

  async updateBanco(id, fields = {}) {
    const b = await Banco.findById(Number(id)).lean();
    if (!b) throw errorNoEncontrado('Banco no encontrado');
    const upd = {};
    if (fields.nombre !== undefined) {
      const limpio = String(fields.nombre || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!limpio) throw errorValidacion('Ingresá el nombre del banco');
      const dup = await Banco.findOne({ _id: { $ne: b._id }, nombre: { $regex: new RegExp(`^${escaparRegex(limpio)}$`, 'i') } }).lean();
      if (dup) throw errorConflicto(`Ya existe el banco "${dup.nombre}"`);
      upd.nombre = limpio;
    }
    if (fields.alias !== undefined)
      upd.alias = String(fields.alias || '')
        .trim()
        .slice(0, 20);
    if (fields.color !== undefined) upd.color = fields.color || '#2563eb';
    if (fields.orden !== undefined) upd.orden = Number(fields.orden) || 0;
    if (fields.activo !== undefined) upd.activo = Boolean(fields.activo);
    const activoFinal = upd.activo ?? b.activo;
    if (fields.es_predeterminado === true) {
      if (!activoFinal) throw errorValidacion('Un banco desactivado no puede ser el predeterminado');
      await Banco.updateMany({ _id: { $ne: b._id } }, { $set: { es_predeterminado: false } });
      upd.es_predeterminado = true;
    }
    // Desactivar el predeterminado: el rol pasa al primer activo que quede. Cambiar el
    // predeterminado nunca toca pagos ya cargados (guardan su banco_id).
    if (!activoFinal && b.es_predeterminado) upd.es_predeterminado = false;
    await Banco.updateOne({ _id: b._id }, { $set: upd });
    if (!(await Banco.exists({ es_predeterminado: true, activo: true }))) {
      const sig = await Banco.findOne({ activo: true }).sort({ orden: 1, _id: 1 }).lean();
      if (sig) await Banco.updateOne({ _id: sig._id }, { $set: { es_predeterminado: true } });
    }
    return { ...withId(await Banco.findById(b._id).lean()), cantidad_usos: await usosBanco(b._id) };
  },

  async reordenarBancos(ids = []) {
    if (!Array.isArray(ids)) throw errorValidacion('ids debe ser una lista');
    const ops = ids
      .map(Number)
      .filter(Number.isInteger)
      .map((bid, i) => ({ updateOne: { filter: { _id: bid }, update: { $set: { orden: i } } } }));
    if (ops.length) await Banco.bulkWrite(ops, { ordered: false });
    return this.getBancos();
  },

  // Con movimientos no se borra (perdería el historial): solo desactivar.
  async deleteBanco(id) {
    const b = await Banco.findById(Number(id)).lean();
    if (!b) throw errorNoEncontrado('Banco no encontrado');
    const usos = await usosBanco(b._id);
    if (usos > 0) throw errorConflicto(`"${b.nombre}" tiene ${usos} movimiento${usos !== 1 ? 's' : ''}: no se puede eliminar, desactivalo`);
    await Banco.deleteOne({ _id: b._id });
    if (b.es_predeterminado) {
      const sig = await Banco.findOne({ activo: true }).sort({ orden: 1, _id: 1 }).lean();
      if (sig) await Banco.updateOne({ _id: sig._id }, { $set: { es_predeterminado: true } });
    }
    return { ok: true, id: b._id, nombre: b.nombre };
  },

  // Guarda los saldos de `fecha`: [{ banco_id, monto }]. Monto vacío/null = borrar el
  // saldo de ese banco ese día. Un saldo viejo sin banco (anterior a la migración) del
  // mismo día se reemplaza por los nuevos.
  async setSaldosCuenta(fecha, saldos = []) {
    if (!esFechaValida(fecha)) throw errorValidacion('Fecha inválida');
    if (!Array.isArray(saldos) || saldos.length === 0) throw errorValidacion('Indicá al menos un saldo');
    const ids = saldos.map(s => Number(s.banco_id));
    const bancos = await Banco.find({ _id: { $in: ids } }).lean();
    const bMap = new Map(bancos.map(b => [b._id, b]));
    const existentes = await CajaMovimiento.find({ fecha, tipo: 'saldo_cuenta' }).lean();
    const cambios = [];
    for (const s of saldos) {
      const bid = Number(s.banco_id);
      const b = bMap.get(bid);
      if (!b) throw errorValidacion('El banco elegido no existe');
      const actual = existentes.find(e => e.banco_id === bid);
      const vacio = s.monto === '' || s.monto === null || s.monto === undefined;
      if (vacio) {
        if (actual) {
          await CajaMovimiento.deleteOne({ _id: actual._id });
          cambios.push({ banco_id: bid, antes: actual.monto, despues: null });
        }
        continue;
      }
      const n = Number(s.monto);
      if (!Number.isFinite(n)) throw errorValidacion(`Saldo inválido para "${b.nombre}"`);
      if (!b.activo && !actual) throw errorValidacion(`El banco "${b.nombre}" está desactivado`);
      if (actual) {
        if (Math.abs((actual.monto || 0) - n) > 0.005) {
          await CajaMovimiento.updateOne({ _id: actual._id }, { $set: { monto: r2(n) } });
          cambios.push({ banco_id: bid, antes: actual.monto, despues: r2(n) });
        }
      } else {
        await CajaMovimiento.create({
          _id: await Counter.next('caja'),
          fecha,
          tipo: 'saldo_cuenta',
          concepto: `Saldo en cuenta — ${b.nombre}`,
          monto: r2(n),
          metodo: 'transferencia',
          banco_id: bid,
          confirmado: null,
          es_especial: false,
          created_at: now(),
        });
        cambios.push({ banco_id: bid, antes: null, despues: r2(n) });
      }
    }
    const legacy = existentes.filter(e => e.banco_id == null);
    if (legacy.length) {
      await CajaMovimiento.deleteMany({ _id: { $in: legacy.map(e => e._id) } });
      cambios.push({ banco_id: null, antes: legacy.reduce((a, e) => a + (e.monto || 0), 0), despues: null });
    }
    const saldosDia = await CajaMovimiento.find({ fecha, tipo: 'saldo_cuenta' }).lean();
    return { ok: true, fecha, cambios, saldos: withIds(saldosDia), total: r2(saldosDia.reduce((a, e) => a + (e.monto || 0), 0)) };
  },

  // Lo que la Caja del Día necesita de los bancos para `fecha`: saldos de ayer por
  // banco (variación), cierre de ayer por banco (precarga del modal de saldos) y los
  // movimientos entre bancos del día.
  async bancosDelDia(fecha) {
    const ayer = sumarDiasISO(fecha, -1);
    const [saldosAyer, cierreAyer, movimientos] = await Promise.all([
      CajaMovimiento.aggregate([{ $match: { fecha: ayer, tipo: 'saldo_cuenta' } }, { $group: { _id: '$banco_id', saldo: { $sum: '$monto' } } }]),
      cierrePorBanco(ayer),
      MovimientoBanco.find({ fecha }).sort({ _id: 1 }).lean(),
    ]);
    return {
      saldos_ayer: Object.fromEntries(saldosAyer.map(s => [s._id ?? 'sin_banco', r2(s.saldo)])),
      cierre_ayer: cierreAyer,
      movimientos: withIds(movimientos),
    };
  },

  async getMovimientosBanco({ desde, hasta } = {}) {
    const f = {};
    if (desde || hasta) {
      f.fecha = {};
      if (desde) f.fecha.$gte = desde;
      if (hasta) f.fecha.$lte = hasta;
    }
    return withIds(await MovimientoBanco.find(f).sort({ fecha: -1, _id: -1 }).limit(2000).lean());
  },

  async createMovimientoBanco(data = {}, usuario = null) {
    if (data.idempotency_key) {
      const ex = await MovimientoBanco.findOne({ idempotency_key: String(data.idempotency_key) }).lean();
      if (ex) return withId(ex);
    }
    const v = await validarMovimientoBanco(data);
    const id = await Counter.next('movimientos_banco');
    try {
      await MovimientoBanco.create({
        _id: id,
        ...v,
        descripcion: validarDescripcion(data.descripcion),
        idempotency_key: data.idempotency_key ? String(data.idempotency_key) : null,
        created_by: usuario,
        created_at: now(),
      });
    } catch (err) {
      if (err.code === 11000 && data.idempotency_key) {
        const ex = await MovimientoBanco.findOne({ idempotency_key: String(data.idempotency_key) }).lean();
        if (ex) return withId(ex);
      }
      throw err;
    }
    return withId(await MovimientoBanco.findById(id).lean());
  },

  async updateMovimientoBanco(id, data = {}, usuario = null) {
    const actual = await MovimientoBanco.findById(Number(id)).lean();
    if (!actual) throw errorNoEncontrado('Movimiento entre bancos no encontrado');
    const v = await validarMovimientoBanco(
      {
        fecha: data.fecha ?? actual.fecha,
        banco_origen_id: data.banco_origen_id ?? actual.banco_origen_id,
        banco_destino_id: data.banco_destino_id ?? actual.banco_destino_id,
        monto: data.monto ?? actual.monto,
      },
      actual
    );
    const set = { ...v, updated_by: usuario, updated_at: now() };
    if (data.descripcion !== undefined) set.descripcion = validarDescripcion(data.descripcion);
    await MovimientoBanco.updateOne({ _id: actual._id }, { $set: set });
    return withId(await MovimientoBanco.findById(actual._id).lean());
  },

  async deleteMovimientoBanco(id) {
    const actual = await MovimientoBanco.findById(Number(id)).lean();
    if (!actual) throw errorNoEncontrado('Movimiento entre bancos no encontrado');
    await MovimientoBanco.deleteOne({ _id: actual._id });
    return { ok: true, id: actual._id };
  },

  // Gráficas de Caja: agregado en Mongo, por período y banco.
  // vista: 'dia' | 'mes' | 'anio'. `bancos` (ids) filtra lo que es transferencia:
  // gastos por transferencia, saldos y su variación. Efectivo y especiales no cambian.
  // Con todos los bancos los totales son los de antes (mismo criterio que la vieja
  // agregación del front: los gastos incluyen pendientes y "sin método" cuenta como
  // transferencia). Los movimientos entre bancos solo entran en la evolución de saldo.
  async getCajaGraficas({ desde, hasta, vista = 'dia', bancos } = {}) {
    if (!esFechaValida(desde) || !esFechaValida(hasta)) throw errorValidacion('Rango de fechas inválido');
    const largo = vista === 'mes' ? 7 : vista === 'anio' ? 4 : 10;
    const k = { $substrBytes: ['$fecha', 0, largo] };
    const filtroBancos = bancos && bancos.length ? new Set(bancos.map(Number)) : null;
    const pasaBanco = bid => !filtroBancos || filtroBancos.has(bid);
    const rango = { fecha: { $gte: desde, $lte: hasta } };

    const [[f], movsBanco] = await Promise.all([
      CajaMovimiento.aggregate([
        { $match: rango },
        {
          $facet: {
            periodos: [{ $group: { _id: k } }],
            flujos: [
              { $match: { tipo: { $in: ['gasto', 'empleado', 'ingreso_extra'] } } },
              {
                $group: {
                  _id: { k, tipo: '$tipo', metodo: '$metodo', banco: '$banco_id', especial: '$es_especial' },
                  total: { $sum: '$monto' },
                },
              },
            ],
            saldos: [{ $match: { tipo: 'saldo_cuenta' } }, { $group: { _id: { fecha: '$fecha', banco: '$banco_id' }, saldo: { $sum: '$monto' } } }],
          },
        },
      ]),
      MovimientoBanco.aggregate([
        { $match: rango },
        { $group: { _id: { fecha: '$fecha', o: '$banco_origen_id', d: '$banco_destino_id' }, monto: { $sum: '$monto' } } },
      ]),
    ]);

    const nuevo = () => ({
      ingresosEfvo: 0,
      gastosEfvo: 0,
      gastosTrans: 0,
      gastosEspeciales: 0,
      gastosTransPorBanco: {},
      ingresosTransPorBanco: {},
      saldoPorBanco: {},
    });
    const map = new Map(f.periodos.map(p => [p._id, nuevo()]));
    const de = key => {
      if (!map.has(key)) map.set(key, nuevo());
      return map.get(key);
    };

    for (const g of f.flujos) {
      const b = de(g._id.k);
      const { tipo, metodo, banco, especial } = g._id;
      const clave = banco ?? 'sin_banco';
      if (tipo === 'gasto') {
        if (especial) b.gastosEspeciales += g.total;
        if (metodo === 'efectivo') b.gastosEfvo += g.total;
        else if (pasaBanco(banco)) {
          b.gastosTrans += g.total;
          b.gastosTransPorBanco[clave] = (b.gastosTransPorBanco[clave] || 0) + g.total;
        }
      } else if (metodo === 'efectivo') {
        b.ingresosEfvo += g.total;
      } else if (metodo === 'transferencia' && pasaBanco(banco)) {
        b.ingresosTransPorBanco[clave] = (b.ingresosTransPorBanco[clave] || 0) + g.total;
      }
    }

    // Saldo por banco: el último cargado de cada banco dentro del período, más los
    // movimientos entre bancos de ese día en adelante (dentro del período).
    const netoPorFecha = new Map(); // fecha → { banco: neto }
    for (const m of movsBanco) {
      const n = netoPorFecha.get(m._id.fecha) || {};
      n[m._id.o] = (n[m._id.o] || 0) - m.monto;
      n[m._id.d] = (n[m._id.d] || 0) + m.monto;
      netoPorFecha.set(m._id.fecha, n);
    }
    const ultimo = new Map(); // `${key}|${banco}` → { fecha, saldo }
    for (const s of f.saldos) {
      if (!pasaBanco(s._id.banco)) continue;
      const key = s._id.fecha.slice(0, largo);
      const id = `${key}|${s._id.banco ?? 'sin_banco'}`;
      const prev = ultimo.get(id);
      if (!prev || s._id.fecha > prev.fecha) ultimo.set(id, { fecha: s._id.fecha, saldo: s.saldo, banco: s._id.banco ?? 'sin_banco', key });
    }
    for (const u of ultimo.values()) {
      let saldo = u.saldo;
      for (const [fecha, n] of netoPorFecha) {
        if (fecha >= u.fecha && fecha.slice(0, largo) === u.key && n[u.banco]) saldo += n[u.banco];
      }
      de(u.key).saldoPorBanco[u.banco] = r2(saldo);
      de(u.key).saldoCuentaLastRaw = (de(u.key).saldoCuentaLastRaw ?? 0) + u.saldo;
    }

    const orden = [...map.keys()].sort();
    const r2obj = o => Object.fromEntries(Object.entries(o).map(([kk, v]) => [kk, r2(v)]));
    let prevSaldo = null;
    const periodos = orden.map(key => {
      const b = map.get(key);
      const saldoCuentaLast = b.saldoCuentaLastRaw ?? null;
      const transDelta = saldoCuentaLast !== null && prevSaldo !== null ? Math.max(saldoCuentaLast - prevSaldo, 0) : 0;
      prevSaldo = saldoCuentaLast;
      return {
        key,
        ingresosEfvo: r2(b.ingresosEfvo),
        gastosEfvo: r2(b.gastosEfvo),
        gastosTrans: r2(b.gastosTrans),
        gastosEspeciales: r2(b.gastosEspeciales),
        totalGastos: r2(b.gastosEfvo + b.gastosTrans),
        saldoCuentaLast: saldoCuentaLast === null ? null : r2(saldoCuentaLast),
        transDelta: r2(transDelta),
        gastosTransPorBanco: r2obj(b.gastosTransPorBanco),
        ingresosTransPorBanco: r2obj(b.ingresosTransPorBanco),
        saldoPorBanco: b.saldoPorBanco,
      };
    });
    return { vista, desde, hasta, periodos };
  },

  async getSubrubrosSumatoria() {
    const subs = await Subrubro.find({ tipo_subrubro: 'sumatoria' }, { nombre: 1, rubro_id: 1, icon: 1 }).sort({ nombre: 1 }).lean();
    return withIds(subs);
  },

  async getConceptosSumatoria(subrubroId) {
    const sub = await getSubrubroSumatoria(subrubroId);
    const [conceptos, usos] = await Promise.all([
      ConceptoSumatoria.find({ subrubro_id: sub._id }).sort({ orden: 1, _id: 1 }).lean(),
      MovimientoSumatoria.aggregate([{ $match: { subrubro_id: sub._id } }, { $group: { _id: '$concepto_id', cantidad: { $sum: 1 } } }]),
    ]);
    const usosMap = new Map(usos.map(u => [u._id, u.cantidad]));
    return conceptos.map(c => ({ ...withId(c), cantidad_movimientos: usosMap.get(c._id) || 0 }));
  },

  async createConceptoSumatoria(subrubroId, { nombre, mostrar_en_caja = true, color = null } = {}) {
    const sub = await getSubrubroSumatoria(subrubroId);
    const limpio = String(nombre || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!limpio) throw errorValidacion('Ingresá el nombre del concepto');
    if (limpio.length > CONCEPTO_MAX) throw errorValidacion(`El nombre no puede superar ${CONCEPTO_MAX} caracteres`);
    const norm = normalizarNombreConcepto(limpio);
    const dup = await ConceptoSumatoria.findOne({ subrubro_id: sub._id, nombre_normalizado: norm }).lean();
    if (dup) {
      throw errorConflicto(
        dup.activo ? `Ya existe el concepto "${dup.nombre}"` : `Ya existe el concepto "${dup.nombre}" (desactivado): reactivalo en vez de crearlo de nuevo`
      );
    }
    const ultimo = await ConceptoSumatoria.findOne({ subrubro_id: sub._id }).sort({ orden: -1 }).lean();
    const id = await Counter.next('sumatoria_conceptos');
    try {
      await ConceptoSumatoria.create({
        _id: id,
        subrubro_id: sub._id,
        nombre: limpio,
        nombre_normalizado: norm,
        mostrar_en_caja: mostrar_en_caja !== false,
        color: color || null,
        activo: true,
        orden: (ultimo?.orden ?? -1) + 1,
        created_at: now(),
      });
    } catch (err) {
      if (err.code === 11000) throw errorConflicto(`Ya existe el concepto "${limpio}"`);
      throw err;
    }
    return { ...withId(await ConceptoSumatoria.findById(id).lean()), cantidad_movimientos: 0 };
  },

  async updateConceptoSumatoria(id, fields = {}) {
    const c = await ConceptoSumatoria.findById(Number(id)).lean();
    if (!c) throw errorNoEncontrado('Concepto no encontrado');
    const upd = {};
    if (fields.nombre !== undefined) {
      const limpio = String(fields.nombre || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!limpio) throw errorValidacion('Ingresá el nombre del concepto');
      if (limpio.length > CONCEPTO_MAX) throw errorValidacion(`El nombre no puede superar ${CONCEPTO_MAX} caracteres`);
      const norm = normalizarNombreConcepto(limpio);
      const dup = await ConceptoSumatoria.findOne({ subrubro_id: c.subrubro_id, nombre_normalizado: norm, _id: { $ne: c._id } }).lean();
      if (dup) throw errorConflicto(`Ya existe el concepto "${dup.nombre}"`);
      upd.nombre = limpio;
      upd.nombre_normalizado = norm;
    }
    if (fields.mostrar_en_caja !== undefined) upd.mostrar_en_caja = Boolean(fields.mostrar_en_caja);
    if (fields.color !== undefined) upd.color = fields.color || null;
    if (fields.activo !== undefined) upd.activo = Boolean(fields.activo);
    if (fields.orden !== undefined) {
      const o = Number(fields.orden);
      if (!Number.isInteger(o) || o < 0) throw errorValidacion('Orden inválido');
      upd.orden = o;
    }
    await ConceptoSumatoria.updateOne({ _id: c._id }, { $set: upd });
    // El concepto del ítem de Caja lleva el nombre: renombrar re-escribe los espejos.
    if (upd.nombre && upd.nombre !== c.nombre) await resyncEspejosSumatoria({ concepto_id: c._id });
    const usos = await MovimientoSumatoria.countDocuments({ concepto_id: c._id });
    return { ...withId(await ConceptoSumatoria.findById(c._id).lean()), cantidad_movimientos: usos };
  },

  async reordenarConceptosSumatoria(subrubroId, ids = []) {
    const sub = await getSubrubroSumatoria(subrubroId);
    if (!Array.isArray(ids)) throw errorValidacion('ids debe ser una lista');
    const propios = new Set((await ConceptoSumatoria.find({ subrubro_id: sub._id }, { _id: 1 }).lean()).map(c => c._id));
    const ops = ids
      .map(Number)
      .filter(i => propios.has(i))
      .map((cid, i) => ({ updateOne: { filter: { _id: cid }, update: { $set: { orden: i } } } }));
    if (ops.length) await ConceptoSumatoria.bulkWrite(ops, { ordered: false });
    return this.getConceptosSumatoria(sub._id);
  },

  // Un concepto con cargas NO se elimina (perdería el detalle de esas cargas): se
  // desactiva. Sin cargas, se borra.
  async deleteConceptoSumatoria(id) {
    const c = await ConceptoSumatoria.findById(Number(id)).lean();
    if (!c) throw errorNoEncontrado('Concepto no encontrado');
    const usos = await MovimientoSumatoria.countDocuments({ concepto_id: c._id });
    if (usos > 0) {
      await ConceptoSumatoria.updateOne({ _id: c._id }, { $set: { activo: false } });
      return { ok: true, eliminado: false, desactivado: true, id: c._id, nombre: c.nombre, cantidad_movimientos: usos };
    }
    await ConceptoSumatoria.deleteOne({ _id: c._id });
    return { ok: true, eliminado: true, desactivado: false, id: c._id, nombre: c.nombre };
  },

  async getMovimientosSumatoria(subrubroId, filtros = {}) {
    const sub = await getSubrubroSumatoria(subrubroId);
    const filtro = filtroSumatoria({ ...filtros, subrubroIds: [sub._id] });
    return withIds(await MovimientoSumatoria.find(filtro).sort({ fecha: -1, _id: -1 }).limit(5000).lean());
  },

  async getMovimientoSumatoria(id) {
    const m = await cargaConNombres(id);
    if (!m) throw errorNoEncontrado('Carga no encontrada');
    return m;
  },

  async createMovimientoSumatoria(subrubroId, data = {}, usuario = null) {
    const sub = await getSubrubroSumatoria(subrubroId);
    const { concepto_id, fecha, monto, descripcion, origen, metodo, idempotency_key } = data;
    // Guarda de idempotencia (doble clic / reenvío): devuelve la carga ya creada.
    if (idempotency_key) {
      const existente = await MovimientoSumatoria.findOne({ idempotency_key: String(idempotency_key) }, { _id: 1 }).lean();
      if (existente) {
        logger.warn({ idempotency_key, sumatoria_mov_id: existente._id }, 'Alta de sumatoria duplicada evitada (idempotency_key)');
        return cargaConNombres(existente._id);
      }
    }
    if (!ORIGENES_SUMATORIA.includes(origen)) throw errorValidacion("origen debe ser 'caja' o 'subrubro'");
    const concepto = await validarConceptoCarga(concepto_id, sub, origen, true);
    const doc = {
      subrubro_id: sub._id,
      concepto_id: concepto._id,
      fecha: validarFechaSumatoria(fecha),
      monto: validarMontoSumatoria(monto),
      descripcion: validarDescripcion(descripcion),
      origen,
      // Solo una carga de Caja tiene método: una del subrubro no mueve plata del día.
      metodo: null,
    };
    doc.banco_id = null;
    if (origen === 'caja') {
      doc.metodo = normalizarMetodoPago(metodo);
      if (!doc.metodo) throw errorValidacion('Elegí el método: efectivo o transferencia');
      doc.banco_id = await resolverBanco(doc.metodo, data.banco_id, { subrubroId: sub._id });
    }
    const id = await Counter.next('sumatoria_movimientos');
    try {
      await MovimientoSumatoria.create({
        _id: id,
        ...doc,
        caja_mov_id: null,
        idempotency_key: idempotency_key ? String(idempotency_key) : null,
        created_by: usuario,
        created_at: now(),
      });
    } catch (err) {
      if (err.code === 11000 && idempotency_key) {
        const ganador = await MovimientoSumatoria.findOne({ idempotency_key: String(idempotency_key) }, { _id: 1 }).lean();
        if (ganador) return cargaConNombres(ganador._id);
      }
      throw err;
    }
    if (origen === 'caja') {
      try {
        const cajaId = await syncCajaSumatoria({ _id: id, ...doc }, sub, concepto);
        await MovimientoSumatoria.updateOne({ _id: id }, { $set: { caja_mov_id: cajaId } });
      } catch (err) {
        // Sin su espejo, una carga "de Caja" no descontaría del día: se deshace.
        await MovimientoSumatoria.deleteOne({ _id: id });
        throw err;
      }
    }
    return cargaConNombres(id);
  },

  async updateMovimientoSumatoria(id, data = {}, usuario = null) {
    const mov = await MovimientoSumatoria.findById(Number(id)).lean();
    if (!mov) throw errorNoEncontrado('Carga no encontrada');
    if (data.origen !== undefined && data.origen !== mov.origen) {
      throw errorValidacion('El origen de una carga no se puede cambiar');
    }
    const sub = await Subrubro.findById(mov.subrubro_id).lean();
    if (!sub) throw errorNoEncontrado('Subrubro no encontrado');
    const cambiaConcepto = data.concepto_id !== undefined && data.concepto_id !== null && Number(data.concepto_id) !== mov.concepto_id;
    const concepto = await validarConceptoCarga(cambiaConcepto ? data.concepto_id : mov.concepto_id, sub, mov.origen, cambiaConcepto);
    const set = { concepto_id: concepto._id, updated_by: usuario, updated_at: now() };
    if (data.fecha !== undefined) set.fecha = validarFechaSumatoria(data.fecha);
    if (data.monto !== undefined) set.monto = validarMontoSumatoria(data.monto);
    if (data.descripcion !== undefined) set.descripcion = validarDescripcion(data.descripcion);
    if (data.metodo !== undefined) {
      const m = normalizarMetodoPago(data.metodo);
      if (mov.origen === 'caja' && !m) throw errorValidacion('Elegí el método: efectivo o transferencia');
      if (mov.origen === 'subrubro' && m) throw errorValidacion('Una carga del subrubro no lleva método: no impacta en la Caja');
      set.metodo = m;
    }
    if (mov.origen === 'caja') {
      const metodoFinal = set.metodo ?? mov.metodo;
      const pedido = data.banco_id !== undefined && data.banco_id !== null && data.banco_id !== '' ? Number(data.banco_id) : (mov.banco_id ?? null);
      set.banco_id = await resolverBanco(metodoFinal, pedido, { exigirActivo: pedido !== mov.banco_id, subrubroId: mov.subrubro_id });
    }
    await MovimientoSumatoria.updateOne({ _id: mov._id }, { $set: set });
    if (mov.origen === 'caja') {
      // La Caja acompaña: monto, método y fecha (cambiar la fecha la muda a la Caja
      // del nuevo día). Si el espejo se hubiera perdido, se recrea.
      const cajaId = await syncCajaSumatoria({ ...mov, ...set }, sub, concepto);
      if (cajaId !== mov.caja_mov_id) await MovimientoSumatoria.updateOne({ _id: mov._id }, { $set: { caja_mov_id: cajaId } });
    }
    return cargaConNombres(mov._id);
  },

  async deleteMovimientoSumatoria(id) {
    const mov = await MovimientoSumatoria.findById(Number(id)).lean();
    if (!mov) throw errorNoEncontrado('Carga no encontrada');
    // Primero el espejo: si fallara, la carga sigue y la Caja no queda con un gasto huérfano.
    await CajaMovimiento.deleteMany({ sumatoria_mov_id: mov._id });
    await MovimientoSumatoria.deleteOne({ _id: mov._id });
    return { ok: true, id: mov._id, origen: mov.origen, caja_mov_id: mov.caja_mov_id };
  },

  // Resumen de un subrubro sumatoria, todo calculado en Mongo:
  //   • total / por_mes / celdas (mes × concepto) / por_origen → con TODOS los filtros.
  //   • tarjetas (por concepto) → con período + origen pero SIN el filtro de concepto,
  //     para que las tarjetas sigan mostrando todos los conceptos y sirvan para filtrar.
  async getResumenSumatoria(subrubroId, filtros = {}) {
    const sub = await getSubrubroSumatoria(subrubroId);
    const filtro = filtroSumatoria({ ...filtros, subrubroIds: [sub._id] });
    const base = filtroSumatoria({ ...filtros, conceptoIds: null, subrubroIds: [sub._id] });
    const mes = { $substrBytes: ['$fecha', 0, 7] };
    const [[f], tarjetas] = await Promise.all([
      MovimientoSumatoria.aggregate([
        { $match: filtro },
        {
          $facet: {
            total: [{ $group: { _id: null, ...GRUPO_TOTAL } }],
            por_mes: [{ $group: { _id: mes, ...GRUPO_TOTAL } }, { $sort: { _id: -1 } }],
            por_concepto: [{ $group: { _id: '$concepto_id', ...GRUPO_TOTAL } }],
            por_origen: [{ $group: { _id: '$origen', ...GRUPO_TOTAL } }],
            celdas: [{ $group: { _id: { mes, concepto_id: '$concepto_id' }, ...GRUPO_TOTAL } }],
          },
        },
      ]),
      MovimientoSumatoria.aggregate([{ $match: base }, { $group: { _id: '$concepto_id', ...GRUPO_TOTAL } }]),
    ]);
    return {
      ...totalR2(f.total[0]),
      por_mes: f.por_mes.map(g => ({ mes: g._id, ...totalR2(g) })),
      por_concepto: f.por_concepto.map(g => ({ concepto_id: g._id, ...totalR2(g) })),
      por_origen: Object.fromEntries(f.por_origen.map(g => [g._id, totalR2(g)])),
      celdas: f.celdas.map(g => ({ mes: g._id.mes, concepto_id: g._id.concepto_id, ...totalR2(g) })),
      tarjetas: tarjetas.map(g => ({ concepto_id: g._id, ...totalR2(g) })),
    };
  },

  // Resumen general de TODOS los subrubros sumatoria: subrubros × conceptos, con los
  // conceptos agrupados por nombre normalizado para poder comparar entre subrubros.
  // `conceptos` = claves normalizadas (las que devuelve `conceptos_disponibles`).
  async getResumenGeneralSumatorias({ mes, desde, hasta, subrubroIds, conceptos, origen } = {}) {
    const subFiltro = { tipo_subrubro: 'sumatoria' };
    if (subrubroIds && subrubroIds.length) subFiltro._id = { $in: subrubroIds.map(Number) };
    const [subs, todosSubs] = await Promise.all([
      Subrubro.find(subFiltro).lean(),
      Subrubro.find({ tipo_subrubro: 'sumatoria' }, { nombre: 1, rubro_id: 1 }).lean(),
    ]);
    const rubros = await Rubro.find({ _id: { $in: [...new Set(todosSubs.map(s => s.rubro_id))] } }, { nombre: 1, local_id: 1 }).lean();
    const locales = await Local.find({ _id: { $in: [...new Set(rubros.map(r => r.local_id))] } }, { nombre: 1 }).lean();
    const rubroMap = new Map(rubros.map(r => [r._id, r]));
    const localMap = new Map(locales.map(l => [l._id, l]));
    const etiqueta = s => {
      const r = rubroMap.get(s.rubro_id);
      return { id: s._id, nombre: s.nombre, rubro_id: s.rubro_id, rubro: r?.nombre || null, local: r ? localMap.get(r.local_id)?.nombre || null : null };
    };

    // Columnas posibles (para el filtro): un nombre visible por clave normalizada.
    const disponibles = await ConceptoSumatoria.aggregate([
      { $match: { subrubro_id: { $in: todosSubs.map(s => s._id) } } },
      { $sort: { orden: 1, _id: 1 } },
      { $group: { _id: '$nombre_normalizado', nombre: { $first: '$nombre' } } },
      { $sort: { _id: 1 } },
    ]);
    const nombreClave = new Map(disponibles.map(d => [d._id, d.nombre]));

    const vacio = { total: 0, cantidad: 0, filas: [], columnas: [], celdas: [] };
    const base = {
      subrubros_disponibles: todosSubs.map(etiqueta).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
      conceptos_disponibles: disponibles.map(d => ({ clave: d._id, nombre: d.nombre })),
    };
    if (subs.length === 0) return { ...vacio, ...base };

    const pipeline = [
      { $match: filtroSumatoria({ mes, desde, hasta, origen, subrubroIds: subs.map(s => s._id) }) },
      { $lookup: { from: ConceptoSumatoria.collection.name, localField: 'concepto_id', foreignField: '_id', as: 'c' } },
      { $unwind: '$c' },
    ];
    if (conceptos && conceptos.length) {
      pipeline.push({ $match: { 'c.nombre_normalizado': { $in: conceptos.map(normalizarNombreConcepto) } } });
    }
    pipeline.push({
      $facet: {
        total: [{ $group: { _id: null, ...GRUPO_TOTAL } }],
        por_subrubro: [{ $group: { _id: '$subrubro_id', ...GRUPO_TOTAL } }],
        por_concepto: [{ $group: { _id: '$c.nombre_normalizado', ...GRUPO_TOTAL } }],
        celdas: [{ $group: { _id: { s: '$subrubro_id', k: '$c.nombre_normalizado' }, ...GRUPO_TOTAL } }],
      },
    });
    const [f] = await MovimientoSumatoria.aggregate(pipeline);
    const subMap = new Map(subs.map(s => [s._id, s]));
    return {
      ...base,
      ...totalR2(f.total[0]),
      filas: f.por_subrubro
        .filter(g => subMap.has(g._id))
        .map(g => ({ ...etiqueta(subMap.get(g._id)), ...totalR2(g) }))
        .sort((a, b) => b.total - a.total),
      columnas: f.por_concepto
        .map(g => ({ clave: g._id, nombre: nombreClave.get(g._id) || g._id, ...totalR2(g) }))
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
      celdas: f.celdas.map(g => ({ subrubro_id: g._id.s, clave: g._id.k, ...totalR2(g) })),
    };
  },

  // Datos de sumatoria de los ítems de Caja espejo (concepto, color, descripción):
  // campo derivado de solo lectura para el badge de la Caja del Día.
  async datosSumatoriaDeCaja(items) {
    const ids = [...new Set(items.map(i => i.sumatoria_mov_id).filter(v => v != null))];
    if (ids.length === 0) return new Map();
    const movs = await MovimientoSumatoria.find({ _id: { $in: ids } }, { concepto_id: 1, descripcion: 1, origen: 1 }).lean();
    const conceptos = await ConceptoSumatoria.find({ _id: { $in: [...new Set(movs.map(m => m.concepto_id))] } }, { nombre: 1, color: 1 }).lean();
    const cMap = new Map(conceptos.map(c => [c._id, c]));
    return new Map(
      movs.map(m => [
        m._id,
        {
          id: m._id,
          concepto_id: m.concepto_id,
          concepto_nombre: cMap.get(m.concepto_id)?.nombre || null,
          color: cMap.get(m.concepto_id)?.color || null,
          descripcion: m.descripcion || '',
        },
      ])
    );
  },

  async getConfig() {
    // Una sola operación: si dos sesiones entran a la vez en una base nueva, una la crea y la otra la lee.
    const cfg = await AppConfig.findOneAndUpdate({ _id: 'main' }, {}, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
    return { ...cfg, id: cfg._id };
  },

  async updateConfig(data) {
    const cfg = await AppConfig.findByIdAndUpdate('main', { $set: data }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    return { ...cfg, id: cfg._id };
  },
};

module.exports = db;
module.exports.calcularProximoDiaMes = calcularProximoDiaMes;
module.exports.calcularVencimientoSub = calcularVencimientoSub;
module.exports.computeSaldosFacturas = computeSaldosFacturas;
module.exports.resolverBanco = resolverBanco;
