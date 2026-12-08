# Cervecería Ombú - Módulo: Barriles y Control de Stock (AE2)
**Autor:** Luciano Rubén Chesani
**Rama:** `ae2/barriles-stock`

Este módulo gestiona el inventario de barriles en frío, la asignación a las canillas del Tap Wall, y el descuento de litros de forma reactiva mediante mensajería asíncrona.

## Arquitectura Implementada
- **Backend:** Node.js / Express
- **Base de Datos:** PostgreSQL 16 (Docker en local, Supabase en producción) - Concurrencia controlada con `SELECT … FOR UPDATE` e índices únicos parciales (RN-03). Migraciones en `db/postgres/`. Hasta la etapa 2 de la migración se usó SQL Server 2022.
- **Caché Efímera:** Redis (Docker) - Patrón de degradación controlada implementado para el resumen del Dashboard.
- **Mensajería Asíncrona:** RabbitMQ (Docker) - Consumidor backend para descuento de stock con validación de idempotencia (RNF-08).
- **Frontend:** Vanilla JS inyectado dinámicamente con interacción mediante modales personalizados HTML/CSS.

## Pasos para Ejecutar el Entorno

### 1. Levantar la Infraestructura
Asegúrese de tener Docker Desktop iniciado. En la raíz del proyecto, levante los contenedores:
\`\`\`bash
docker compose up -d
\`\`\`
*Nota: Esto levantará PostgreSQL (solo en `127.0.0.1:15432`), Redis, RabbitMQ, la API, el worker y el cliente. La API y el worker esperan a que PostgreSQL esté listo.*

### 2. Configurar Variables de Entorno
Copie `.env.example` a `.env` en la raíz y complete `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` y `POSTGRES_PORT` (la API y el worker de Docker arman la conexión con esos valores). Para correr la API desde el host, complete también `DATABASE_URL` (y `DATABASE_SSL=true` si es Supabase):
\`\`\`env
DATABASE_URL=postgresql://<USUARIO>:<PASSWORD>@localhost:15432/ombudb
DATABASE_SSL=false
\`\`\`
Complete también los secretos de seguridad (la API **no arranca** sin ellos; mínimo 32 caracteres y distintos entre sí). Generelos con `openssl rand -hex 32` y no los comparta:
\`\`\`env
JWT_SECRET=
COMPROBANTE_SECRET=
CLIENT_ORIGIN=http://localhost:8080
\`\`\`

### 3. Instalar Dependencias e Inicializar Base de Datos
Desde la terminal, ingrese a la carpeta del servidor e instale los paquetes:
\`\`\`bash
cd server
npm install
npm run init-db
\`\`\`
*Este comando corre en orden las migraciones de `db/postgres/` (esquema, stock, seguridad, datos de demo, `search_path`, stock para la API y RLS). No borra nada: se puede correr sobre una base con datos. Con Docker: `docker compose exec api node init-db.js`.*

### 4. Iniciar el Servidor API y el Consumidor
En la misma carpeta `server/`, encienda la aplicación:
\`\`\`bash
node index.js
\`\`\`
*Verá en consola que el servidor Express está activo y que el Worker de RabbitMQ se encuentra escuchando eventos.*

### 5. Crear usuarios e ingresar
No hay usuarios ni contraseñas en el repositorio. Cree el primero por consola (pide la contraseña sin mostrarla):
\`\`\`bash
docker compose exec api npm run crear-usuario   # o, desde server/: npm run crear-usuario
\`\`\`
Abra el cliente en `http://localhost:8080` (el origen tiene que coincidir con `CLIENT_ORIGIN`) e ingrese. El menú muestra solo lo que su rol puede hacer. La terminal NFC ingresa con un usuario de rol **Terminal**. Ver la sección *Seguridad*.

## Seguridad

Resumen; el detalle de roles, permisos y rutas está en [`docs/ROLES_Y_PERMISOS.md`](docs/ROLES_Y_PERMISOS.md) y el contrato en [`docs/openapi.yaml`](docs/openapi.yaml).

| Tema | Cómo funciona |
|---|---|
| Login | `POST /api/auth/login` con email y contraseña. Contraseñas con **bcrypt** (costo 12). Email inexistente y contraseña incorrecta responden igual. |
| Sesión | **JWT de acceso de 15 min** (HS256, firmado con `JWT_SECRET`) que el cliente guarda **solo en memoria**. **Refresh token** en cookie `ombu_refresh` **httpOnly, Secure, SameSite=Strict**, `Path=/api/auth`, 8 h; en Redis se guarda solo su hash y se **rota** en cada uso. `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/me`. |
| Autorización | `protegerApi` exige JWT en todo `/api` salvo la lista explícita `RUTAS_PUBLICAS` (`server/middleware/auth.js`). `autorizar(permiso)` por ruta: sin token **401**, sin permiso **403** (`SIN_PERMISO`). |
| Fuerza bruta | **Bloqueo de la cuenta 15 min tras 5 intentos fallidos** (423) y **rate limit de 10 logins por minuto por IP** (429). |
| Auditoría | Logins (exitosos, fallidos, bloqueados, de usuarios inactivos) y cada 403 quedan en `auditoria_acceso` con usuario, IP y resultado. |
| Usuarios | Pantalla **Usuarios** (solo Admin): alta, rol, activar/desactivar, reseteo de contraseña. Cada cambio cierra las sesiones del afectado. Cada usuario puede cambiar su propia contraseña. |
| Recargas | `POST /api/tarjetas/:id/recargas` (Cajero, Encargado y Admin). Registra el **empleado del usuario logueado**, nunca uno enviado por el cliente. |
| Comprobante | Público pero con **enlace firmado** (HMAC-SHA256 con `COMPROBANTE_SECRET`, vence en 15 min). Sin firma válida: 401. |
| CORS | Solo `CLIENT_ORIGIN` (lista separada por comas), con credenciales. Detrás de Caddy hay un solo origen. |
| Secretos | Solo por variables de entorno (`.env`, `deploy/.env`, nunca en el repo). La API **no arranca** si falta `JWT_SECRET` o `COMPROBANTE_SECRET`. Ya no existen `ADMIN_TOKEN`, `TERMINAL_TOKEN` ni `DEMO_MODE`, y el cliente no tiene tokens. |
| Proxy | `TRUST_PROXY` (por ejemplo `1` detrás de Caddy) para que el rate limit y la auditoría vean la IP real. |

## Stock (etapa 4)

Circuito completo del barril, desde que llega hasta que se retira. Las reglas viven en la base (`db/postgres/002_stock.sql` y `006_stock_api.sql`); la API (`server/services/stockService.js` y `server/repositories/stockRepo.js`) llama a sus funciones dentro de una transacción y no repite la lógica en Node.

| Operación | Ruta | Permiso | En la base |
|---|---|---|---|
| Recepción (uno o varios barriles) | `POST /api/stock/recepciones` | `stock.recepcionar` | cabecera + barriles En depósito + detalle en una transacción; el trigger valida el proveedor y registra el movimiento. Remito único por proveedor (409) |
| Cambiar el barril de una canilla | `POST /api/canillas/:id/cambiar-barril` | `barriles.operar` | `sp_cambiar_barril_canilla` |
| Conectar en una canilla libre / desconectar | `POST /api/barriles/conectar` · `POST /api/barriles/:id/desconectar` | `barriles.operar` | `sp_conectar_barril` · `sp_desconectar_barril` |
| Ajustar litros (barril no conectado) | `POST /api/barriles/:id/ajuste` | `stock.ajustar` | `sp_ajustar_litros_barril` |
| Retirar (baja lógica) | `DELETE /api/barriles/:id` | `stock.ajustar` | `sp_retirar_barril`: Retirado si quedan litros, Vacío si no |
| Depósito, stock por cerveza, movimientos | `GET /api/stock/deposito` · `/resumen` · `/movimientos` | `stock.ver` | barriles En depósito · `vw_stock_cervezas` (alerta SIN STOCK / STOCK BAJO / DISPONIBLE, caché Redis 60 s) · `movimientostockbarril` con filtros y paginado |

- **Quién operó:** el empleado sale del JWT y el usuario queda en cada movimiento (`id_usuario`, vía `ombu.stock_usuario`).
- **Errores de la base → HTTP:** 404 si no existe, 409 si el estado no lo permite o la canilla está ocupada, 400 si los datos son inválidos.
- **El barril que sale de una canilla con litros vuelve al depósito** y se puede volver a conectar (antes quedaba Retirado); los barriles de la semilla también. Retirado es solo la baja explícita.
- **Concurrencia con el despacho:** el cambio bloquea la canilla (`FOR NO KEY UPDATE`) y los barriles; el despacho bloquea el barril. Uno espera al otro: no se pierden ni se duplican litros (probado en `tests/integracion_stock.test.js`).
- **Panel:** Canillas y barriles (cambiar eligiendo de una lista del depósito), Depósito (recepción, ajuste y retiro con confirmación), Stock por cerveza y Movimientos. El Cajero consulta, pero no ve las acciones.

## Despliegue (etapa 5)

En producción la base es **Supabase** (PostgreSQL gestionado). En la máquina que publica solo corren la API, el worker, Redis, RabbitMQ, el cliente y **Caddy**, con `docker-compose.deploy.yml` (compose autónomo: no lleva SQL Server ni Postgres). Guía paso a paso y solución de problemas: [`deploy/LEEME_DESPLIEGUE.md`](deploy/LEEME_DESPLIEGUE.md).

Hay dos modos:

1. **Túnel (principal):** una notebook con Docker publica el panel con **Cloudflare Tunnel** (`https://….trycloudflare.com`), sin abrir puertos. Es lo que se usó en el AE4.
2. **VM (opcional):** una VM (por ejemplo, Azure for Students) con Caddy y HTTPS automático de Let's Encrypt sobre su dominio.

### Desde cero

Lo hace el equipo **una sola vez, en Supabase** (no desde el deploy):

1. Correr las migraciones en el SQL Editor, en orden `001` → `006` → `090` (si la base ya tenía hasta la `005`: correr `006_stock_api.sql` y después de nuevo `090_rls.sql`). Ver [`db/postgres/README.md`](db/postgres/README.md).
2. El rol del backend `ombu_app` tiene que tener login (en Supabase se crea a mano antes de la `090`: `CREATE ROLE ombu_app LOGIN PASSWORD '…'`). Copiar la cadena del **Session pooler** (puerto 5432; el usuario queda `ombu_app.<project-ref>`).
3. Crear los usuarios del panel, uno por rol, desde cualquier máquina con el repo (las contraseñas no van al repo):
   ```bash
   cd server && npm ci
   DATABASE_URL='<cadena del Session pooler>' DATABASE_SSL=true npm run crear-usuario
   ```
   Admin y Encargado van vinculados a un empleado Encargado; la Terminal, sin empleado.

En la máquina que publica:

```bash
./deploy/generar_env_vm.sh --tunel          # crea deploy/runtime/tunel.env con secretos nuevos (no los muestra)
nano deploy/runtime/tunel.env               # completar DATABASE_URL (Session pooler, usuario ombu_app)
mv deploy/runtime/tunel.env deploy/.env     # deploy/.env nunca se commitea
./deploy/levantar.sh --primera-vez          # verifica la base (no crea ni borra nada), levanta y abre el túnel
./deploy/smoke-test.sh --credenciales deploy/runtime/smoke.env   # prueba de punta a punta contra la URL
```

Modo VM: `./deploy/desplegar_vm.sh <IP> <dominio> <email> [rama]` (genera `deploy/runtime/vm.env`, prepara la VM por SSH, copia el `.env` y levanta con `--vm --primera-vez`).

| Pieza | Rol |
|---|---|
| `docker-compose.deploy.yml` | Compose autónomo (proyecto `ombu-deploy`). API y worker con `DATABASE_URL` + `DATABASE_SSL=true`; secretos desde el `.env` (si falta uno, no levanta). Solo Caddy publica puertos |
| `deploy/Caddyfile` | Único origen: `/api/*` → API, el resto → cliente. Cabeceras `nosniff`/`DENY`/`no-referrer`. Basic auth **opcional** (apagado salvo que `BASIC_AUTH_USER` tenga valor) |
| `deploy/levantar.sh` | Valida el `.env`, genera `config.js` (sin tokens), fija `TRUST_PROXY` según el modo (túnel = 2, VM = 1), levanta, espera `/api/health` y abre el túnel. **No corre migraciones**: `--primera-vez` solo verifica que la base responda y tenga la tabla `usuario` |
| `deploy/smoke-test.sh` | Contra la URL, con `curl` y `jq`: health, login de cada rol, 401/403, stock, tap NFC, despacho de prueba idempotente, comprobante, movimiento de stock, refresh y logout. Credenciales por variables de entorno o un archivo fuera del repo |
| `deploy/reset-demo.sh` | Vuelve saldos, barriles 1–7 y canillas a la semilla con `psql` y las funciones de stock. Pide escribir `RESTAURAR`. No borra despachos, recargas ni movimientos |
| `deploy/apagar.sh` | Apaga túnel y contenedores sin borrar volúmenes (la base está en Supabase) |
| `deploy/.env` | **Privado, nunca se commitea.** Plantilla con solo los nombres: `deploy/.env.deploy.example` |

Pruebas automatizadas que no necesitan infraestructura (aisladas, sin base ni red):

```bash
cd server && node --test --test-force-exit $(ls tests/*.test.js | grep -v -e ae3_carga -e ae3_estres)
```

## Verificación local y CI (AE4 B01)

Desde `server/`, ejecutar `npm ci --no-audit --no-fund` y `npm run test:unit` con Node.js 24 LTS. Esta selección usa dobles y fixtures en memoria. El workflow **AE4 CI** ejecuta las mismas pruebas y construye la imagen del backend en el runner sin publicarla. [Informe de implementación y verificación B01](portafolio/AE4/AE4_B01_CI_PIPELINE_REPORT.md).

## Rendimiento (AE4)

Medición real de latencia por request, hecha el 10/11/2026 sobre el stack de despliegue local del AE4 (todavía con SQL Server), entrando por Caddy en `http://127.0.0.1:8088`.

- **Herramienta:** `deploy/carga/medir_latencia.js`, un script Node sin dependencias que cronometra cada request por separado (media, p50, p95, p99, máximo, requests/s y tasa de error).
- **Máquina:** Linux 6.14 x86_64, 8 CPU, 7 GB de RAM. Todos los contenedores corren en el mismo equipo que el generador de carga.
- **Escenario despachos:** cada usuario virtual hace tap (`POST /api/nfc/autenticar`) y Media Pinta (`POST /api/despachos`) en las canillas 1–7, con su propia tarjeta de prueba. La latencia informada es la de `POST /api/despachos`. Antes de cada corrida se ejecuta `reset-demo.sh`.
- **Cómo reproducirlo:**
  ```bash
  # Ingresa con un usuario de prueba de rol Terminal (las credenciales, solo por variables de entorno)
  export CARGA_EMAIL=... CARGA_PASSWORD=...
  BASE=http://127.0.0.1:8088 node deploy/carga/medir_latencia.js canillas 10 20
  BASE=... TARJETAS=T1,T2,... node deploy/carga/medir_latencia.js despachos 10 15
  ```

| Endpoint | Concurrencia | Duración | Requests | req/s | Media | p95 | p99 | Errores |
|---|---|---|---|---|---|---|---|---|
| `GET /api/canillas` | 10 | 20 s | 8052 | 402,4 | 24,8 ms | 69,4 ms | 110,2 ms | 0 % |
| `GET /api/canillas` | 50 | 20 s | 9607 | 477,7 | 104,2 ms | 166,0 ms | 190,2 ms | 0 % |
| `POST /api/despachos` | 1 | 15 s | 1009 | 67,3 | 10,0 ms | 13,7 ms | 18,7 ms | 0 % |
| `POST /api/despachos` | 5 | 15 s | 1442 | 96,1 | 44,9 ms | 82,4 ms | 99,2 ms | 3,05 % (409) |
| `POST /api/despachos` | 10 | 15 s | 1424 | 94,7 | 98,2 ms | 145,8 ms | 168,0 ms | 1,83 % (409) |
| `POST /api/despachos`, todos en la canilla 1 | 10 | 2 s | 184 | 87,6 | 99,4 ms | 141,4 ms | 147,7 ms | 0 % |

**Cómo leer los errores:** los 409 de las corridas con 5 y 10 usuarios no son fallas. Son barriles agotados: en ambas hubo exactamente 1398 respuestas 201, que es todo el stock (6 barriles × 200 Medias Pintas + 198 del barril 1). No hubo errores 5xx.

**Cuello de botella medido:**
1. **Despachos.** El throughput se estanca en unos 95 req/s entre 5 y 10 usuarios mientras la latencia se duplica (Ley de Little: 10 / 0,098 s ≈ 102 req/s). Con todos los usuarios en una sola canilla el techo es casi el mismo (87,6 req/s), así que el bloqueo de la fila del barril (`UPDLOCK`) no es el limitante principal a esta carga, y el pool (`max: 50`) no se llena con 10 usuarios. El techo lo pone el trabajo síncrono por despacho (transacción SQL + Redis) en una sola instancia de la API; hace falta perfilar para separar CPU de la API y commit de SQL Server.
2. **Outbox (parte asíncrona).** El publicador toma 50 eventos cada 2 s (`server/workers/outboxPublisher.js:15-16`), es decir unos **25 eventos/s**. Después de las corridas quedaron 3209 eventos pendientes, y se vaciaron a unos 250 cada 10 s. Con carga sostenida de 95 despachos/s la cola crece unos 70 eventos/s: la consistencia eventual del stock (canilla en "Sin Stock") se retrasa minutos, aunque el cobro sigue siendo inmediato y correcto.
3. **Propuesta.** Que el publicador repita la lectura sin esperar mientras el lote venga lleno, y sumar una segunda instancia tomando pendientes con `UPDLOCK, READPAST` para que no publiquen el mismo evento. Para la API: medir CPU por contenedor y, si es la API, dos réplicas detrás de Caddy (mejora 11).

## Mejoras diagnosticadas

Problemas detectados y **no** corregidos en esta entrega, presentados como *observación → diagnóstico → plan*. Las correcciones ya aplicadas en AE4 son: UPDLOCK en la lectura de stock (Padlet 2), idempotencia atómica `SET NX` + `GETDEL` de la sesión (Padlet 1), invalidación de caché al conectar/retirar barriles y comprobante sin UID completo ni saldo (Padlet 3).

| # | Observación | Diagnóstico | Plan |
|---|---|---|---|
| 1 | El comprobante `GET /api/despachos/:id/comprobante` responde sin token | No hay control de propietario (IDOR); la terminal lo abre con `window.open`, que no puede enviar `Authorization` | **Hecho (etapa 3):** enlace firmado con HMAC y vencimiento de 15 min. Pendiente: QR de validación |
| 2 | CORS acepta cualquier origen | El callback de `cors` termina siempre en `callback(null, true)` (`server/index.js`) | **Hecho (etapa 3):** solo `CLIENT_ORIGIN`, con credenciales |
| 3 | Canillas, barriles y stock ejecutan SQL en el controlador | Anti-patrón "Controlador Gordo": mezcla HTTP y datos (Mantenibilidad) | **Hecho para barriles y stock (etapa 4):** `stockService` + `stockRepo`. Pendiente: canillas |
| 4 | Algunas entradas inválidas terminan en 500 | Lista de estados de canilla distinta del CHECK de la base; número duplicado y tipos de `conectarBarril` sin validar | **Hecho para stock (etapa 4):** validación de entrada y traducción de `OM1xx`/`23505` a 400/404/409 |
| 5 | No se puede dar de alta un barril y conectarlo | El modelo no tiene estado `Disponible`; conectar acepta cualquier barril no retirado, incluso uno en uso | **Hecho (etapa 4):** recepción con ID generado → `En depósito`; conectar y cambiar solo desde `En depósito`, eligiendo de una lista en el panel |
| 6 | `/api/health` abre una conexión AMQP en cada llamada | Costo de conexión por sondeo; también devuelve 503 si cae RabbitMQ aunque la API siga operativa | Reusar el canal compartido y separar liveness de readiness |
| 7 | El Outbox Publisher corre con `setInterval` dentro de la API | Con dos réplicas ambas publicarían los mismos eventos | Proceso propio con una sola instancia, o `UPDLOCK, READPAST` al tomar pendientes |
| 8 | Tokens fijos por rol, sin JWT | Credenciales compartidas y sin expiración | **Hecho (etapa 3):** usuarios con bcrypt, JWT de 15 min, refresh en cookie httpOnly y permisos por rol |
| 9 | La "latencia media" de las pruebas de estrés baja al subir la carga | Se calcula como tiempo total ÷ N (inverso del throughput); no hay p95 | **Hecho:** latencia por request con media y p95 en la sección *Rendimiento*; falta reemplazar las pruebas `ae3_*` |
| 10 | Parte de las pruebas no ejercita código real y no hay E2E | `dia4`/`dia6` validan objetos locales; la pirámide queda sin el 10 % E2E | Reemplazarlas por pruebas con dobles sobre los servicios y sumar E2E del recorrido NFC → despacho → PDF |
| 11 | CI B01 definido; registry, CD y alta disponibilidad pendientes | Pruebas y build sin publicación en GitHub Actions; primera corrida remota por verificar. Despliegue manual con una sola réplica | Verificar B01 por SHA; después, publicar por digest y evaluar redundancia y healthchecks |
| 12 | `init-db.js` borra todas las tablas | Script pensado para desarrollo | Inicialización idempotente que solo crea el esquema si no existe |
