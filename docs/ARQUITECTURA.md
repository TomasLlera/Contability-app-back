# Arquitectura del backend de Kontia

API REST en Node.js + Express sobre MongoDB (Mongoose). Cada comercio corre su propia instancia: un backend y una base por comercio (`scripts/new-tenant.js` genera las variables para levantar una nueva).

## Capas

```mermaid
flowchart TD
    C[Frontend React] -->|HTTP + JWT| S[server.js<br/>helmet, CORS, rate limit de login]
    S --> A[middleware/authJwt.js<br/>token + estado vigente del usuario]
    A --> R[routes/*.js<br/>21 archivos, uno por recurso]
    R --> G[requireAdmin / requireSuperAdmin]
    R --> AU[middleware/audit.js<br/>registra cada mutación]
    R --> D[db.js<br/>lógica de negocio y consultas]
    R -. consultas directas .-> M
    D --> M[models.js<br/>29 modelos Mongoose]
    M --> DB[(MongoDB)]
    AU --> M
    R --> U[utils/<br/>tz, excelReport, inconsistencias]
    R --> E[errorHandler.js<br/>400 / 404 / 413 / 500]
```

| Capa | Archivos | Qué hace |
|---|---|---|
| Entrada | `server.js` | Valida `MONGODB_URI` y `JWT_SECRET` (≥ 32 caracteres) al arrancar, aplica helmet y CORS, limita el login a 15 intentos cada 15 minutos, crea índices y cierra limpio ante SIGTERM/SIGINT. |
| Autenticación y permisos | `middleware/authJwt.js`, `requireAdmin.js`, `requireSuperAdmin.js` | Verifica el JWT y además confirma contra la base que el usuario siga activo, con su rol **actual** (caché en memoria de 30 s). Tres roles: `superadmin`, `admin`, `viewer`. |
| Auditoría | `middleware/audit.js` | Envuelve `res.json` en toda mutación y guarda usuario, IP, acción, recurso y un `diff` con el estado previo y la respuesta, con contraseñas y tokens redactados. |
| Rutas | `routes/*.js` | Validan la entrada y delegan. Las más viejas llaman a `db.js`; las más nuevas consultan los modelos directamente (ver deuda técnica). |
| Lógica de negocio | `db.js` | Saldos por factura, imputación de pagos, sincronización con la Caja, bancos, sumatorias, vencimientos. |
| Datos | `models.js` | Esquemas, índices (incluidos los únicos parciales de idempotencia) e IDs numéricos auto-increment con `Counter`. |
| Utilidades | `utils/tz.js`, `utils/excelReport.js`, `utils/inconsistencias.js` | Fechas en hora argentina, estilos de los reportes Excel y verificaciones de integridad Caja ↔ Subrubros. |

## Patrones

| Patrón | Dónde | Para qué |
|---|---|---|
| **Middleware** (cadena de responsabilidad de Express) | `authJwt`, `requireAdmin`, `requireSuperAdmin`, `audit`, `errorHandler` | Cada preocupación transversal en un solo lugar. |
| **Fábrica de guardas** | `requireRole(roles, mensaje)` en `authJwt.js` | `requireAdmin` y `requireSuperAdmin` salen de la misma función. |
| **Decorador** sobre la respuesta | `audit.js` envuelve `res.json` | Registrar la mutación sin que cada ruta lo haga a mano. |
| **Data Access Object / Service** | `db.js` | Concentra consultas y reglas de negocio fuera de las rutas. |
| **Idempotencia** | `idempotency_key` + índice único parcial en `Movimiento`, `CajaMovimiento`, `MovimientoSumatoria` y `MovimientoBanco`; claves determinísticas como `pago-sync-<id>` | Un doble clic o un reintento no duplica un pago ni un ítem de Caja. El índice es el respaldo final ante dos altas simultáneas (error `E11000` tolerado). |
| **Espejo / sincronización** | `syncCajaPago`, `syncCajaRemito`, `syncCajaSumatoria`, `syncPendientesCaja` | El subrubro es la fuente de verdad; la Caja del Día tiene un reflejo que se reescribe en cada cambio. |
| **Reconciliación idempotente** | `POST /api/caja/auto-sync` (`reconciliarAutoSync`) | Trae al día los pendientes de Caja según el estado actual de cada factura; correrlo dos veces da lo mismo. |
| **Turnos en memoria** | `utils/turnos.js`: `unaImportacion` (movimientos, compras de IVA y stock) y `enTurno` (bancos y saldo en cuenta) | Dos pedidos juntos no crean lo mismo dos veces. La segunda importación recibe un 409; en bancos y saldos, el segundo pedido espera al primero. Depende de que haya una sola instancia del backend. |
| **Asignación FIFO** | `computeAplicaciones` en `db.js` | Imputa pagos y notas de crédito: primero los vinculados a mano, después los libres por antigüedad. |
| **Singleton en base** | `AppConfig`, `CajaConfig`, `IvaConfig` (`_id: 'main'`) | Configuración global en un solo documento. |
| **Borrado lógico** | Productos, bancos y conceptos de sumatoria con historial se desactivan en lugar de borrarse | No perder la historia contable. |
| **Validación en el borde** | `validarMovimiento`, `sanitizar` en recordatorios, validaciones de Caja | Errores 400 claros antes de tocar la base. |

## Recorrido de un pago: del subrubro a la Caja

Un usuario registra en el subrubro de un proveedor un pago de una factura, por transferencia.

1. **`POST /api/movimientos/:subrubroId/pago-vinculado`** ([routes/movimientos.js](../routes/movimientos.js)).
   - `authJwt` confirma que el usuario existe, está activo y cuál es su rol hoy.
   - `requireAdmin` exige `admin` o `superadmin`.
   - `audit('movimiento_pago_vinculado')` queda esperando la respuesta para registrarla.
2. **`db.crearPagoVinculado`** ([db.js](../db.js)):
   - Rechaza el pago si el subrubro no existe o es de tipo sumatoria.
   - Si llega una `idempotency_key` que ya existe, devuelve el pago anterior en lugar de crear otro.
   - Valida el tipo (`pago` o `nota_credito`) y que el monto sea mayor a 0. Una nota de crédito nunca puede superar el saldo pendiente de la factura.
   - Calcula los saldos **antes** del pago, para el detalle que va a la auditoría.
   - Resuelve el banco: el del pago, el predeterminado del subrubro o el predeterminado general (`resolverBanco`).
   - Crea el `Movimiento` de tipo `pago` con `facturas_vinculadas_ids`. El índice único de `idempotency_key` frena una carrera.
3. **`recalcularPagos(subrubroId)`**: con todos los movimientos del subrubro, `computeAplicaciones` calcula el saldo de cada factura (monto − pagos y notas de crédito vinculados − pagos libres por FIFO). Marca `pagado: true` las que llegaron a 0, con tolerancia de centavos. Después `syncPendientesCaja` ajusta el monto de los pendientes de Caja de esas facturas, o los borra si quedaron saldadas.
4. **`syncCajaPago`**: como el pago nació en el subrubro (`caja_mov_id` vacío), crea su espejo en `CajaMovimiento`:
   - `tipo: 'gasto'` y `confirmado: true`: ya es plata que salió. En un subrubro de tipo deuda es un `ingreso_extra`.
   - La fecha es la **fecha real del pago**, no el vencimiento.
   - Lleva el método y el `banco_id` del pago.
   - Usa `origen: 'subrubro'` y la clave `pago-sync-<id>`, así el mismo pago nunca genera dos ítems de Caja.
5. **Respuesta:** el pago creado con el detalle de aplicación por factura (saldo anterior → posterior). `audit` guarda ese detalle en `Audit`.

El camino inverso también existe. Al confirmar un pendiente desde la Caja (`POST /api/caja/:id/confirmar`), se crea el pago en el subrubro con `caja_mov_id`, y por eso no se genera un segundo espejo. Si hubo descuento por pago, se crea además una nota de crédito vinculada a la factura.

## Decisiones

- **Una instancia por comercio.** Cada comercio tiene su backend y su base. Aísla los datos sin agregar un `tenant_id` a cada colección.
- **Un solo proceso del backend.** Producción usa el plan gratis de Render, con una sola instancia. Los turnos de `utils/turnos.js` viven en la memoria del proceso y dependen de eso: con dos instancias, o si dos versiones conviven un momento durante un deploy, no se ven entre sí. Antes de sumar instancias hay que pasarlos a la base.
- **IDs numéricos con `Counter`** en lugar de `ObjectId`. Mantiene los IDs que venían del sistema anterior (`scripts/migrate.js`) y son legibles en la auditoría. Al restaurar un backup, los contadores se recalculan con el `_id` máximo de cada colección en lugar de copiarse.
- **El rol se lee de la base en cada request**, no del token. Desactivar a alguien, bajarle el rol o cambiarle la contraseña (`token_version`) corta su sesión al instante, sin esperar los 7 días del JWT.
- **El subrubro es la fuente de verdad y la Caja es un espejo.** Las reglas de saldo viven en un solo lugar.
- **Las sumatorias tienen colecciones propias** (`ConceptoSumatoria`, `MovimientoSumatoria`), así no pueden colarse en saldos, deuda, IVA ni dashboard. Ese filtro es estructural.
- **Los movimientos entre bancos viven fuera de `CajaMovimiento`**: nunca son gasto ni ingreso.
- **Fechas en hora argentina en todo el backend** (`utils/tz.js`, `APP_TZ`), sin depender de la zona del servidor.
- **El backup de la web no exporta contraseñas, y su import no toca usuarios ni auditoría**, para que restaurar no deje a nadie sin poder entrar ni falsee la traza.
- **El backup de la consola (`npm run backup`) guarda las mismas colecciones** (una sola lista, `utils/coleccionesBackup.js`), pero con las contraseñas encriptadas: sirve para rehacer una base completa y no se comparte. `backups/` está en `.gitignore`. `npm run restore` no toca los usuarios si alguno viene sin contraseña o si la lista viene vacía.

## Por qué `xlsx` está en `vendor/`

`xlsx` (SheetJS) lee los Excel que suben los usuarios en movimientos, IVA y stock. Su autor dejó de publicar en npm: ahí la última versión es la 0.18.5, que tiene dos fallas de seguridad conocidas, corregidas en la 0.19.3 y la 0.20.2. Las versiones nuevas están solo en el sitio oficial, `https://cdn.sheetjs.com`.

Por eso el paquete oficial está guardado en `vendor/xlsx-0.20.3.tgz` y `package.json` apunta a ese archivo, igual que en el frontend. Así, instalar no depende de que ese sitio funcione, y `package-lock.json` guarda la huella del archivo: si cambia, `npm ci` falla.

**No instalar `xlsx` desde npm** (`npm install xlsx` volvería a la 0.18.5) ni copias publicadas por terceros.

Las actualizaciones no aparecen solas: hay que mirar cada tanto los [avisos de seguridad](https://cdn.sheetjs.com/advisories/) y las versiones en el sitio oficial. Para actualizar, reemplazando `X.Y.Z`, y a la par del frontend:

1. `curl -o vendor/xlsx-X.Y.Z.tgz https://cdn.sheetjs.com/xlsx-X.Y.Z/xlsx-X.Y.Z.tgz`
2. `npm install ./vendor/xlsx-X.Y.Z.tgz`
3. Borrar el `.tgz` anterior y revisar que en `package-lock.json` solo cambien `xlsx` y sus dependencias.
4. `npm test` con `TZ=UTC` (como trabaja Render) y con `TZ=America/Argentina/Buenos_Aires`. `tests/importar-excel.test.js` lee archivos guardados en `tests/archivos/`: si cambia una fecha o un monto, no seguir hasta entender por qué.

### Qué cambió al pasar de la 0.18.5 a la 0.20.3

- **Excel con base 1904.** Algunos Excel, sobre todo de versiones viejas para Mac, cuentan los días desde 1904 y no desde 1900. La 0.18.5 no lo tenía en cuenta y se guardaban fechas 4 años y 1 día anteriores (01/07/2025 quedaba como 30/06/2021). Ahora se guarda el día correcto. Lo importado antes no se corrige solo, y si se vuelve a importar no se detecta como duplicado.
- **CSV de stock.** Un texto con forma de hora, como `10:30`, ahora se lee como número (0,4375).
- **Solo con el servidor en hora argentina.** Las fechas de los `.xlsx` ya no suman 48 segundos.

## Tope al restaurar un backup

`POST /api/backup/import` rechaza con 400 los ZIP que descomprimidos superan `MAX_BACKUP_DESCOMPRIMIDO_MB` (100 MB, en `routes/backup.js`), y también los dañados. También rechaza con 400 los backups, en ZIP o JSON, con alguna colección que no venga como lista. Todo se revisa antes de escribir, así que un rechazo no cambia ningún dato. `npm run restore` revisa las colecciones con la misma función (`utils/validarBackup.js`).

- El tope suma todos los archivos del ZIP. El export guarda los datos dos veces (`backup.json` y un archivo por sector), así que alcanza para unos 50 MB de datos.
- Existe porque un ZIP de pocos KB puede ocupar varios GB al abrirse y dejar al servidor sin memoria. Antes de subirlo, mirar cuánta memoria tiene el servidor: al leer el JSON se usa bastante más que su tamaño.

## Deuda técnica

| Tema | Situación | Propuesta |
|---|---|---|
| **`db.js` concentra demasiado** | 2.922 líneas con locales, rubros, subrubros, movimientos, saldos, Caja, bancos y sumatorias en un solo objeto. | Separarlo por dominio (`movimientos`, `caja`, `bancos`, `sumatorias`), moviendo de a un módulo por vez con la suite como red. |
| **Rutas con consultas directas** | `caja`, `iva`, `recordatorios`, `registro`, `stock`, `backup` y `reportes` usan los modelos de Mongoose sin pasar por `db.js`, mezclando HTTP con reglas de negocio. | Llevar esa lógica a servicios por dominio cuando se toque cada módulo. |
| **Complejidad** | 20 funciones por encima del tope de 25 (ESLint las marca como aviso). La más alta, 71, es el handler de `PUT /api/caja/:id`. | Partirlas en funciones chicas con tests de caracterización antes de cada cambio. |
| **Sin tipos** | JavaScript sin control de tipos. `tsc --checkJs` reporta 114 errores sin modo estricto y 1.435 con modo estricto. | Arrancar con JSDoc y `checkJs` archivo por archivo, empezando por `utils/` y `models.js`. |
| **Contraseña de un usuario inexistente** | `PUT /api/users/:id/password` responde `{ ok: true }` aunque el id no exista, en lugar de 404. | Devolver 404 cuando `findByIdAndUpdate` no encuentra al usuario, con un test. |
| **Nombre viejo en textos** | El README del ZIP de backup y el remitente del email todavía dicen "CA-Gestión" / "Contabilidad". | Cambiar los textos (afecta lo que ve el usuario, por eso va aparte). |
| **Tests lentos** | La suite completa tarda ~10 minutos porque cada archivo levanta su propio MongoDB en memoria. | Compartir una instancia por corrida (`globalSetup`) o correr en paralelo con una base por worker. |
| **Montos en los CSV de stock** | En los CSV separados por punto y coma, `POST /api/stock/import-productos` lee mal la coma decimal: `1.234,56` entra como 1,23456, `1234,56` como 123456 y `0,5` como 5. Pasa igual con `xlsx` 0.18.5 y 0.20.3. En `.xlsx` y `.xls` con celdas numéricas no pasa. | Leer el CSV como texto y convertir los montos con formato argentino, con tests. Mientras tanto, importar stock en `.xlsx`. |
| **Avisos de `npm audit` por `exceljs`** | `exceljs` 4.4.0 trae `unzipper` y `uuid` en versiones con fallas conocidas. No se pueden aprovechar en Kontia: `exceljs` solo crea los reportes, no lee archivos de usuarios; `unzipper` falla al extraer a disco, que no se usa, y `uuid` en funciones que `exceljs` no llama. No hay una versión estable más nueva. | Dejarlo así y actualizar cuando salga una versión corregida. No usar `npm audit fix --force`: bajaría `exceljs` a la 1.7.0. Si algún día se leen con `exceljs` archivos subidos por usuarios, revisarlo antes. |
| **"Buscar y después crear" en dos pasos** | Si dos pedidos llegan juntos, los dos pueden ver que el registro no existe e intentar crearlo. Las importaciones, los bancos y el saldo en cuenta ya van de a uno (`utils/turnos.js`). Quedan: el primer superadmin (`seedAdminIfNeeded` en `routes/auth.js`) y el alta de usuario (`POST /api/users`), donde el índice único evita el duplicado pero uno recibe un error 500 en lugar de "El usuario ya existe"; y el alta de rubro (`createRubro`), que puede quedar repetido. | En usuarios, tratar el `E11000` como "ya existe". En rubros, usar `enTurno`. |
| **Funciones reservadas sin implementar** | Retenciones bancarias y fecha de acreditación de tarjetas (`retencion_pct`, `monto_neto`, `fecha_acreditacion` quedan en `null`). | Están como issues. |
