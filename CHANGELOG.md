# Changelog — Kontia backend

## Sin publicar

### Corrección: facturas sin fecha en el recálculo de vencimientos
- `recomputarVencimientosSubrubro` (y `scripts/backfill-vencimientos.js`) filtraban
  con `$ne: null, $ne: ''` en el mismo objeto: la segunda clave pisaba a la primera
  y las facturas con `fecha: null` entraban al recálculo. Ahora usan
  `fecha: { $nin: [null, ''] }`. Test nuevo que fallaba antes del cambio.

### Calidad (sin cambios de comportamiento)
- **Tests:** de 387 a 438. Nuevos tests de backup e import, reportes de registro,
  IVA con carga manual y permisos de superadmin. Los tests ya no pueden leer el
  `.env` real (`dotenv` se reemplaza por un stub y `tests/env.js` fija las 11
  variables, con `RESEND_API_KEY` vacía).
- **Limpieza:** comentarios que solo repetían el código, separadores y referencias
  internas; variables y exports sin uso. `migrate.js` pasa a `scripts/migrate.js`.
  Los dos TODO de tarjetas pasan a issues.
- **Formato:** Prettier en todo el código (commit en `.git-blame-ignore-revs`).
- **Estándar:** ESLint (`recommended` + aviso de complejidad > 25), scripts
  `lint`, `format`, `format:check` y `coverage`, `.editorconfig` y CI con el
  trabajo `verificar` (lint, formato y tests) en cada pull request y push a `main`.
- **Documentación:** README en inglés, `docs/ARQUITECTURA.md`, `CONTRIBUTING.md`
  y `.env.example` con las 11 variables.

### Multi-banco en Caja del Día y Gráficas
- Colecciones nuevas `Banco` (nombre, alias, color, predeterminado, activo,
  orden) y `MovimientoBanco` (movimientos entre bancos propios: no son gasto ni
  ingreso y viven fuera de `CajaMovimiento`).
- `banco_id` en `CajaMovimiento`, `Movimiento` (pagos) y `MovimientoSumatoria`.
  Obligatorio en transferencias (sin banco → el predeterminado), null en efectivo.
- Saldo en cuenta: un `saldo_cuenta` por día y por banco (`PUT /caja/saldos-cuenta`);
  el total es la suma. `GET /caja/dia` devuelve `bancos` (saldos y cierre de ayer
  por banco, movimientos entre bancos del día).
- `POST /caja/:id/confirmar` acepta `banco_id` (pago en lote / parcial). Cambiar el
  banco de un pago confirmado desde la Caja lo cambia también en el subrubro.
- API `/api/bancos` (ABM; con movimientos no se borra, se desactiva) y
  `/api/bancos/movimientos`.
- `GET /caja/graficas`: series de caja agregadas en Mongo por período y banco
  (con todos los bancos, mismos totales que antes).
- Excel mensual de caja: columna Banco, gastos por transferencia por banco y hoja
  "Entre bancos". Backup y auditoría incluyen bancos y movimientos entre bancos.
- **Migración:** `npm run migrar-bancos -- --dry-run` y luego `npm run migrar-bancos`
  (idempotente; verifica que los totales diarios no cambien).

### Subrubro tipo Sumatoria
- Nuevo `tipo_subrubro: 'sumatoria'`: acumula cargas por concepto (ej. retiros
  de un socio), sin estados, vencimientos ni saldos. Facturas/Gastos y Deuda no
  cambian y no requieren migración.
- Colecciones nuevas `ConceptoSumatoria` y `MovimientoSumatoria` (no usan
  `Movimiento`, así no entran en saldos, deuda, dashboard, IVA ni reportes).
- El `origen` de la carga (fijo desde el alta) decide si toca la Caja:
  `caja` crea un único espejo en `CajaMovimiento` (`origen: 'sumatoria'`,
  `sumatoria_mov_id`, gasto sin ciclo de confirmación) que descuenta según el
  método; `subrubro` no crea nada en la Caja, así que ninguna consulta de Caja
  puede incluirlo. Editar/borrar desde la Caja edita/borra la carga.
- API `/api/sumatorias`: conceptos (crear, renombrar, reordenar, `mostrar_en_caja`,
  color, desactivar — con cargas no se borran), cargas, resumen por subrubro y
  resumen general (`$group` en Mongo; conceptos agrupados por nombre normalizado).
- Un subrubro no puede pasar de/a Sumatoria si tiene datos. Facturas, pagos,
  importación de Excel y gastos de Caja vinculados se rechazan en una sumatoria.
- Backup/restore incluye las dos colecciones; auditoría con recursos
  `sumatoria_movimiento` / `sumatoria_concepto`; nueva verificación
  `sumatoria_desincronizada` en `/audit/inconsistencias`.

## 1.1.0 — 2026-09-30

Versión que sale de la auditoría del 29/09/2026. Al arrancar, el servidor migra
solo el índice de Caja y crea los índices nuevos; no hace falta ningún paso
manual.

### Caja del Día
- **Fecha real al confirmar.** Si no llega fecha, el pago se registra hoy
  (hora argentina); una fecha futura se rechaza (400). Antes el pago quedaba en
  el día que se estaba mirando o en el vencimiento del ítem.
- **Próximos vencimientos:** `GET /caja/proximos` y `GET /caja/dia` los
  devuelven para pagarlos por adelantado desde hoy (ventana mínima de 7 días).
- **Pago parcial:** `POST /caja/:id/confirmar` acepta `monto`; el resto queda
  como un pendiente nuevo de la misma factura. Una factura puede tener varios
  ítems confirmados y un solo pendiente.
- **Editar boleta:** `GET/PUT /caja/:id/boleta` corrige monto, percepción IVA e
  IIBB de la factura de un pendiente.
- Los gastos manuales sin confirmar creados desde el 29/09 se arrastran a los
  días siguientes (`CAJA_ARRASTRE_MANUAL_DESDE`).
- `PUT /caja/:id` rechaza confirmar/revertir y cambiar monto, fecha o tipo de
  ítems vinculados a una factura o a un pago.
- Editar un remito ya no pisa su pago confirmado; editar en el subrubro un pago
  nacido en Caja actualiza el ítem; borrar un pago con descuento borra su NC.
- `GET /caja/dia`: todo lo del día en una request.

### Seguridad
- Cada request confirma que el usuario siga activo y usa su rol actual;
  `/auth/refresh` no renueva usuarios desactivados; cambiar la contraseña
  cierra las sesiones abiertas (`token_version`).
- Validación de entrada en movimientos y Caja (tipos, fechas reales, montos);
  errores de validación 400 y "no encontrado" 404 en vez de 500.
- Regex con texto del usuario escapado; uploads con límite de 10 MB; login con
  datos no textuales → 400; HTML escapado en el email de alertas.

### Auditoría
- `GET /audit/inconsistencias`: verificaciones de integridad Caja ↔
  Subrubros (solo lectura).

### Datos
- Restaurar un backup recalcula los contadores de IDs en vez de copiarlos.
- Import de Excel: importes negativos entran como nota de crédito; las
  facturas sin vencimiento toman el del subrubro.
- Borrados en cascada limpian las referencias (Caja, productos,
  recordatorios, configuración).
- IVA: una "Factura de Crédito Electrónica" ya no se resta como NC.
- "Hoy" y el mes actual en hora argentina en todo el backend.

### Performance
- Proyección de campos en las lecturas masivas de movimientos, rango de fechas
  en vez de regex en el dashboard, índices nuevos.

### Otros
- `GET /api/health` informa la versión.
- Se quitan `GET /caja/vencimientos-sync` (sin uso) y scripts de debug viejos;
  `check-doc.js` pasa a `backfill-documento.js`.

## 1.0.0

Versión anterior a la auditoría.
