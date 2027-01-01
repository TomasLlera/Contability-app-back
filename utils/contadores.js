const models = require('../models');

// Contador (Counter._id) → modelo cuyos _id numera. Tras importar, cada contador se
// recalcula con el _id máximo de su colección.
const CONTADORES = {
  locales: 'Local',
  rubros: 'Rubro',
  subrubros: 'Subrubro',
  movimientos: 'Movimiento',
  campos_rubro: 'Campo',
  categorias_movimiento: 'Categoria',
  caja: 'CajaMovimiento',
  productos: 'Producto',
  movimientos_stock: 'MovimientoStock',
  iva_compras: 'IvaCompra',
  iva_ventas: 'IvaVenta',
  iva_creditos: 'IvaCredito',
  ventas_sistema: 'VentaSistema',
  tarjetas: 'TarjetaTransaccion',
  recordatorios: 'Recordatorio',
  users: 'User',
  audit: 'Audit',
  sumatoria_conceptos: 'ConceptoSumatoria',
  sumatoria_movimientos: 'MovimientoSumatoria',
  bancos: 'Banco',
  movimientos_banco: 'MovimientoBanco',
};

// Deja cada contador en max(_id) de su colección (y nunca por debajo de lo que ya
// tenía). Antes se restauraba el valor del backup: en modo "merge" un backup viejo
// bajaba los contadores por debajo de los _id existentes y las altas siguientes
// chocaban con E11000; con `users` y `audit` pasaba siempre, porque esas colecciones
// no se restauran pero su contador sí (y writeAudit tragaba el error en silencio).
async function recalcularContadores(seqAntes) {
  for (const [nombre, modelo] of Object.entries(CONTADORES)) {
    const Model = models[modelo];
    if (!Model) continue;
    const max =
      (
        await Model.findOne({ _id: { $type: 'number' } }, { _id: 1 })
          .sort({ _id: -1 })
          .lean()
      )?._id || 0;
    const seq = Math.max(max, seqAntes.get(nombre) || 0);
    await models.Counter.updateOne({ _id: nombre }, { $set: { seq } }, { upsert: true });
  }
}

module.exports = recalcularContadores;
