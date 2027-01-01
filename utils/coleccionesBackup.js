// Colecciones que se respaldan: la única lista, para el backup de la web y el de la consola (`npm run backup`).
// `file` es el nombre de su archivo JSON dentro del ZIP.
const COLECCIONES_BACKUP = [
  { model: 'Local', file: 'locales' },
  { model: 'Rubro', file: 'rubros' },
  { model: 'Subrubro', file: 'subrubros' },
  { model: 'Movimiento', file: 'movimientos' },
  { model: 'ConceptoSumatoria', file: 'sumatoria_conceptos' },
  { model: 'MovimientoSumatoria', file: 'sumatoria_movimientos' },
  { model: 'Banco', file: 'bancos' },
  { model: 'MovimientoBanco', file: 'movimientos_banco' },
  { model: 'Campo', file: 'campos' },
  { model: 'Categoria', file: 'categorias' },
  { model: 'CajaMovimiento', file: 'caja_movimientos' },
  { model: 'CajaConfig', file: 'caja_config' },
  { model: 'AppConfig', file: 'configuracion' },
  { model: 'ImportConfig', file: 'import_config' },
  { model: 'Producto', file: 'productos' },
  { model: 'MovimientoStock', file: 'movimientos_stock' },
  { model: 'IvaCompra', file: 'iva_compras' },
  { model: 'IvaVenta', file: 'iva_ventas' },
  { model: 'IvaConfig', file: 'iva_config' },
  { model: 'IvaCredito', file: 'iva_creditos' },
  { model: 'IvaAjuste', file: 'iva_ajustes' },
  { model: 'VentaSistema', file: 'ventas_sistema' },
  { model: 'TarjetaTransaccion', file: 'tarjetas' },
  // Los recordatorios se respaldan; sus eventos (qué se mostró/completó cada día) no:
  // son telemetría operativa acotada, igual que CajaDescarte, y restaurarlos falsearía
  // el historial. Al importar, cada usuario arranca el día limpio.
  { model: 'Recordatorio', file: 'recordatorios' },
  { model: 'User', file: 'usuarios' }, // la web la exporta SIN password_hash; la consola, completa
  { model: 'Audit', file: 'auditoria' },
  { model: 'Counter', file: 'counters' }, // preserva los auto-increment
];

module.exports = { COLECCIONES_BACKUP };
