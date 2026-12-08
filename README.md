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

### 3. Instalar Dependencias e Inicializar Base de Datos
Desde la terminal, ingrese a la carpeta del servidor e instale los paquetes:
\`\`\`bash
cd server
npm install
npm run init-db
\`\`\`
*Este comando corre en orden las migraciones de `db/postgres/` (esquema, stock, seguridad, datos de demo, `search_path` y RLS). No borra nada: se puede correr sobre una base con datos. Con Docker: `docker compose exec api node init-db.js`.*

### 4. Iniciar el Servidor API y el Consumidor
En la misma carpeta `server/`, encienda la aplicación:
\`\`\`bash
node index.js
\`\`\`
*Verá en consola que el servidor Express está activo y que el Worker de RabbitMQ se encuentra escuchando eventos.*

### 5. Ejecutar el Frontend
Abra el archivo `client/index.html` utilizando la extensión **Live Server** en Visual Studio Code.
Navegue a la sección **"Barriles y Stock"** en el menú lateral para ver el dashboard en tiempo real, visualizar la velocidad de la caché y probar la reasignación de barriles mediante el modal interactivo.

## Despliegue (AE4)

La solución se publica en Internet con **Docker Compose + Caddy + Cloudflare Tunnel**, sin abrir puertos. Guía de 1 página: [`deploy/LEEME_DESPLIEGUE.md`](deploy/LEEME_DESPLIEGUE.md).

```bash
cp deploy/.env.deploy.example deploy/.env   # completar (o usar el .env privado del equipo)
./deploy/levantar.sh --primera-vez          # solo la primera vez: crea y carga OmbuDB (pide confirmación)
./deploy/levantar.sh                        # arranques siguientes; imprime la URL pública https://….trycloudflare.com
./deploy/apagar.sh                          # apaga túnel y contenedores SIN borrar volúmenes
```

| Pieza | Rol |
|---|---|
| `docker-compose.deploy.yml` | Override del compose base: proyecto `ombu-deploy`, secretos desde `deploy/.env`, puertos internos solo en `127.0.0.1`, servicio `caddy` |
| `deploy/Caddyfile` | Único origen: `/api/*` → `api:3000`, resto → `client:80`; headers `nosniff`/`DENY`; `basic_auth` solo en páginas estáticas. `SITE_ADDRESS=:80` (túnel) o un dominio (VM con TLS automático) |
| `deploy/levantar.sh` | Verifica requisitos, genera `config.js` del cliente con tokens rotados, levanta, espera SQL Server y `/api/health`, inicializa la base solo con `--primera-vez`, abre el túnel |
| `deploy/.env` | **Privado, nunca se commitea** (`.gitignore`). Contraseñas, tokens y credenciales de acceso |

Pruebas automatizadas que no necesitan infraestructura (aisladas, sin base ni red):

```bash
cd server && node --test --test-force-exit $(ls tests/*.test.js | grep -v -e ae3_carga -e ae3_estres)
```

## Verificación local y CI (AE4 B01)

Desde `server/`, ejecutar `npm ci --no-audit --no-fund` y `npm run test:unit` con Node.js 24 LTS. Esta selección usa dobles y fixtures en memoria. El workflow **AE4 CI** ejecuta las mismas pruebas y construye la imagen del backend en el runner sin publicarla. [Informe de implementación y verificación B01](portafolio/AE4/AE4_B01_CI_PIPELINE_REPORT.md).

## Rendimiento (AE4)

Medición real de latencia por request, hecha el 10/11/2026 sobre el stack de despliegue local (`./deploy/levantar.sh --sin-tunel`), entrando por Caddy en `http://127.0.0.1:8088`.

- **Herramienta:** `deploy/carga/medir_latencia.js`, un script Node sin dependencias que cronometra cada request por separado (media, p50, p95, p99, máximo, requests/s y tasa de error).
- **Máquina:** Linux 6.14 x86_64, 8 CPU, 7 GB de RAM. Todos los contenedores corren en el mismo equipo que el generador de carga.
- **Escenario despachos:** cada usuario virtual hace tap (`POST /api/nfc/autenticar`) y Media Pinta (`POST /api/despachos`) en las canillas 1–7, con su propia tarjeta de prueba. La latencia informada es la de `POST /api/despachos`. Antes de cada corrida se ejecuta `reset-demo.sh`.
- **Cómo reproducirlo:**
  ```bash
  BASE=http://127.0.0.1:8088 TERMINAL_TOKEN=... node deploy/carga/medir_latencia.js canillas 10 20
  BASE=... TERMINAL_TOKEN=... TARJETAS=T1,T2,... node deploy/carga/medir_latencia.js despachos 10 15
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
| 1 | El comprobante `GET /api/despachos/:id/comprobante` responde sin token | No hay control de propietario (IDOR); la terminal lo abre con `window.open`, que no puede enviar `Authorization` | URL firmada temporal (token en Redis con TTL) que sirva también como QR de validación |
| 2 | CORS acepta cualquier origen | El callback de `cors` termina siempre en `callback(null, true)` (`server/index.js`) | Rechazar orígenes fuera de `CLIENT_ORIGIN`; con Caddy el navegador ya usa un único origen |
| 3 | Canillas, barriles y stock ejecutan SQL en el controlador | Anti-patrón "Controlador Gordo": mezcla HTTP y datos (Mantenibilidad) | Extraer `services/` y `repositories/` como en el módulo de despachos |
| 4 | Algunas entradas inválidas terminan en 500 | Lista de estados de canilla distinta del CHECK de la base; número duplicado y tipos de `conectarBarril` sin validar | Validación de esquema en el backend y traducción de errores SQL a 400/409 |
| 5 | No se puede dar de alta un barril y conectarlo | El modelo no tiene estado `Disponible`; conectar acepta cualquier barril no retirado, incluso uno en uso | Propuesta IB: estado `Disponible`, alta con ID generado, selector en el panel y conectar solo desde `Disponible` |
| 6 | `/api/health` abre una conexión AMQP en cada llamada | Costo de conexión por sondeo; también devuelve 503 si cae RabbitMQ aunque la API siga operativa | Reusar el canal compartido y separar liveness de readiness |
| 7 | El Outbox Publisher corre con `setInterval` dentro de la API | Con dos réplicas ambas publicarían los mismos eventos | Proceso propio con una sola instancia, o `UPDLOCK, READPAST` al tomar pendientes |
| 8 | Tokens fijos por rol, sin JWT | Credenciales compartidas y sin expiración | Login con JWT firmado (expiración, rol, sujeto) |
| 9 | La "latencia media" de las pruebas de estrés baja al subir la carga | Se calcula como tiempo total ÷ N (inverso del throughput); no hay p95 | **Hecho:** latencia por request con media y p95 en la sección *Rendimiento*; falta reemplazar las pruebas `ae3_*` |
| 10 | Parte de las pruebas no ejercita código real y no hay E2E | `dia4`/`dia6` validan objetos locales; la pirámide queda sin el 10 % E2E | Reemplazarlas por pruebas con dobles sobre los servicios y sumar E2E del recorrido NFC → despacho → PDF |
| 11 | CI B01 definido; registry, CD y alta disponibilidad pendientes | Pruebas y build sin publicación en GitHub Actions; primera corrida remota por verificar. Despliegue manual con una sola réplica | Verificar B01 por SHA; después, publicar por digest y evaluar redundancia y healthchecks |
| 12 | `init-db.js` borra todas las tablas | Script pensado para desarrollo | Inicialización idempotente que solo crea el esquema si no existe |
