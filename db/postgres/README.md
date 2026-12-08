# Migraciones PostgreSQL · Cervecería Ombú

Etapa 1 de la migración de SQL Server a PostgreSQL (después Supabase). Se corren en orden: `001` → `002` → `003` → `004` → `005` → `006` → `090`. Son scripts de texto plano, numerados y **re-ejecutables**: correrlos dos veces seguidas no falla ni duplica filas.

| Orden | Script | Qué hace |
|---|---|---|
| 1 | `001_esquema.sql` | Las 13 tablas del sistema (traducción de `server/db/schema.sql`) más `despachoprocesadostock` (antes la creaba el worker). PK, FK, CHECK, UNIQUE e índices parciales. |
| 2 | `002_stock.sql` | Módulo de stock de Luciano: estados nuevos de barril, `cerveza.stock_minimo_litros`, `recepcionbarriles`, `detallerecepcionbarril`, `movimientostockbarril`, vista `vw_stock_cervezas`, funciones `sp_cambiar_barril_canilla` y `sp_ajustar_litros_barril`, y triggers de auditoría. |
| 3 | `003_seguridad.sql` | `usuario`, `rol`, `permiso`, `rol_permiso` y `auditoria_acceso`. Carga los roles y permisos. **No crea usuarios ni contraseñas.** |
| 4 | `004_datos.sql` | Datos de demo: los de `schema.sql` (incluye 2504 despachos y 300 recargas históricos) más los barriles de prueba del módulo de stock. |
| 5 | `005_search_path.sql` | Fija `search_path = public, pg_temp` en las 6 funciones (corrige el aviso "Function Search Path Mutable" de Supabase). Las funciones nuevas lo fijan en su propia definición (ver 006). |
| 6 | `006_stock_api.sql` | Módulo de stock para la API (etapa 4): columna `movimientostockbarril.id_usuario` (la llenan los triggers desde `ombu.stock_usuario`); nueva versión de `sp_cambiar_barril_canilla` (el barril que sale vuelve a **En depósito** si tiene litros, y acepta barriles con saldo inicial); funciones nuevas `sp_conectar_barril`, `sp_desconectar_barril` y `sp_retirar_barril`. Todas con `search_path = public, pg_temp`; quita `EXECUTE` a `public`, `anon` y `authenticated` y lo da a `ombu_app` (si esos roles no existen, los saltea). |
| 7 | `090_rls.sql` | RLS en todas las tablas, con la política `backend_ombu` para `ombu_app`. Hay que volver a correrlo **cada vez que se agrega una tabla**. |
| — | `verificaciones.sql` | Pruebas (no modifica datos). Ver más abajo. |

## Cómo correrlos con `psql`

```bash
export PGURL="postgresql://USUARIO@HOST:PUERTO/BASE"   # la contraseña, en ~/.pgpass o PGPASSWORD
for f in 001_esquema 002_stock 003_seguridad 004_datos 005_search_path 006_stock_api 090_rls; do
  psql "$PGURL" -X -v ON_ERROR_STOP=1 -f "db/postgres/$f.sql" || break
done
psql "$PGURL" -X -v ON_ERROR_STOP=1 -f db/postgres/verificaciones.sql
```

- `-v ON_ERROR_STOP=1` hace que `psql` se detenga ante el primer error. Sin esta opción sigue de largo y deja la base a medias.
- Correr los scripts **como dueño de las tablas**: el usuario `postgres` en Supabase o el de `POSTGRES_USER` en local.
- **En Supabase**, antes de `090_rls.sql` hay que crear el rol del backend con su contraseña (paso 1 de la guía RLS):
  `CREATE ROLE ombu_app LOGIN PASSWORD '...';`. Si no existe, `090_rls.sql` lo crea **sin login**: sirve para probar en local, pero el backend no podría conectarse con él.
- **En Supabase, si la base ya existía (etapa 4):** correr `006_stock_api.sql` y **después de nuevo `090_rls.sql`**, para que la columna y las funciones nuevas queden con los permisos y el RLS de siempre.
- **Base local que ya existía:** alcanza con correr solo `006_stock_api.sql` (no borra datos).

## En local, con Docker

Desde la etapa 2, el servicio `postgres` de `docker-compose.yml` es la base de la API y el worker: arranca con `docker compose up`. Toma usuario, contraseña y base del `.env` de la raíz (`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` y `POSTGRES_PORT`; los nombres están en `.env.example`). Esta carpeta se monta en el contenedor `postgres` como `/migraciones` y en el de la API como `/db/postgres`.

La forma más simple de correr las migraciones es el runner de la API (no destructivo, frena ante el primer error):

```bash
docker compose up -d
docker compose exec api node init-db.js
```

Con `psql`, a mano:

```bash
docker compose up -d postgres
for f in 001_esquema 002_stock 003_seguridad 004_datos 005_search_path 006_stock_api 090_rls; do
  docker exec -i ombu-postgres sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f /migraciones/'"$f"'.sql' || break
done
docker exec -i ombu-postgres sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /migraciones/verificaciones.sql'
```

Queda publicado solo en `127.0.0.1:15432`.

## Decisiones de la traducción

- **Nombres sin comillas:** quedan en minúscula (`barril`, `tarjetanfc`, `eventooutbox`), así una consulta como `SELECT * FROM Barril` sigue funcionando.
- **Tipos:**

  | SQL Server | PostgreSQL |
  |---|---|
  | `IDENTITY` | `GENERATED ALWAYS AS IDENTITY` |
  | `DATETIME` / `DATETIME2` | `timestamptz` |
  | `DECIMAL` | `numeric` |
  | `VARCHAR(MAX)` / `NVARCHAR` | `text` / `varchar` |

  `eventooutbox.payload` queda como `text` para no cambiar lo que escribe la API.
- **Índices filtrados → índices parciales:**
  - `uq_barril_canilla_conectado`: una canilla, un barril conectado.
  - `uq_preciocerveza_vigenteactual`: un precio vigente por cerveza y formato.
  - `ix_outbox_pendientes` y `ux_movimientostockbarril_despacho`.
- **Ids fijos:** los datos de demo se cargan con `OVERRIDING SYSTEM VALUE`. Al final se ajusta cada identity para que siga después del mayor id.
- **Zona horaria:** las fechas de la semilla, que no tenían zona, se interpretan como hora de Argentina.
- **Equivalencias de T-SQL en el módulo de stock:**

  | T-SQL | PostgreSQL |
  |---|---|
  | `SESSION_CONTEXT` | `set_config('ombu.stock_<clave>', valor, true)` / `current_setting('ombu.stock_<clave>', true)` (helpers `fn_stock_ctx_set` y `fn_stock_ctx`) |
  | `WITH (UPDLOCK, HOLDLOCK)` | `SELECT … FOR UPDATE` |
  | `THROW 501xx, 'mensaje'` | `RAISE EXCEPTION 'mensaje' USING ERRCODE = 'OM1xx'`, con el mismo número y el mismo mensaje |

  Claves de contexto: `tipo`, `empleado`, `canilla`, `despacho`, `recepcion` y `motivo` (más `usuario`, desde 006: el usuario del sistema que operó).
- **Cambio respecto de la función de Luciano (006):** en `sp_cambiar_barril_canilla` el barril que sale con litros pasaba a `Retirado`, y un Retirado nunca se puede volver a conectar: un barril a medio consumir que se sacaba para limpiar la línea o cambiar de variedad quedaba perdido. Ahora vuelve a `En depósito` (sin datos de conexión; la historia queda en los movimientos) y `Retirado` queda solo para la baja explícita (`sp_retirar_barril`, que usa el mismo criterio de Luciano: Retirado si quedan litros, Vacío si no).
- **Bloqueo de la canilla:** las funciones de 006 la bloquean con `FOR NO KEY UPDATE` (no `FOR UPDATE`). Dos cambios en la misma canilla igual se ponen en fila, pero un despacho en curso, que al insertar en `despacho` pide `KEY SHARE` sobre la canilla por la FK, ya no queda en deadlock con el cambio de barril.
- **Vista con `security_invoker`:** `vw_stock_cervezas` respeta el RLS de quien la consulta. Sin eso, Supabase la marca como "security definer view".

### Códigos de error propios

| Código | Función | Motivo |
|---|---|---|
| `OM101` | trigger de recepción | barril no apto para recibir (no está en depósito, no está completo o es de otro proveedor) |
| `OM110` | `sp_ajustar_litros_barril` | el empleado no existe o no está habilitado (debe ser Encargado o Reposición) |
| `OM111` | `sp_ajustar_litros_barril` | falta el motivo |
| `OM112` | `sp_ajustar_litros_barril` | el barril no existe |
| `OM113` | `sp_ajustar_litros_barril` | el barril está conectado |
| `OM114` | `sp_ajustar_litros_barril` | litros fuera de rango |
| `OM115` | `sp_ajustar_litros_barril` | estado inválido |
| `OM116` | `sp_ajustar_litros_barril` | un barril en 0 L debe quedar Vacío o Agotado |
| `OM117` | `sp_ajustar_litros_barril` | un barril Vacío o Agotado no puede tener litros |
| `OM118` | `sp_ajustar_litros_barril` | volver a En depósito exige que no tenga datos de conexión |
| `OM119` | `sp_ajustar_litros_barril` | el ajuste no produce ningún cambio |
| `OM120` | `sp_cambiar_barril_canilla` | la canilla no existe |
| `OM121` | `sp_cambiar_barril_canilla` | la canilla no está Activa ni Sin Stock |
| `OM122` | `sp_cambiar_barril_canilla` | el empleado no está habilitado |
| `OM123` | `sp_cambiar_barril_canilla` | falta el motivo |
| `OM124` | `sp_cambiar_barril_canilla` | el barril nuevo no existe |
| `OM125` | `sp_cambiar_barril_canilla` | el barril nuevo ya es el conectado |
| `OM126` | `sp_cambiar_barril_canilla` | el barril nuevo no está En depósito o no tiene litros |
| `OM127` | `sp_cambiar_barril_canilla` | el barril nuevo no tiene recepción registrada |
| `OM128` | `sp_cambiar_barril_canilla` | no se pudo desconectar el barril anterior |
| `OM129` | `sp_cambiar_barril_canilla` | no se pudo conectar el barril nuevo |
| `OM130` | `sp_conectar_barril` | la canilla ya tiene un barril conectado (para reemplazarlo, cambio de barril) |
| `OM131` | `sp_desconectar_barril` | el empleado no está habilitado |
| `OM132` | `sp_desconectar_barril` | falta el motivo |
| `OM133` | `sp_desconectar_barril`, `sp_retirar_barril` | el barril no existe |
| `OM134` | `sp_desconectar_barril` | el barril no está conectado |
| `OM135` | `sp_retirar_barril` | el barril está conectado (primero se desconecta o se cambia) |
| `OM136` | `sp_retirar_barril` | el barril no está En depósito |
| `OM140` | `004_datos.sql` | no hay empleado habilitado para cargar el stock de prueba |

## Verificaciones (`verificaciones.sql`)

- **Guía del módulo de stock, secciones 7.1 a 7.7:**
  - Resumen de stock, barriles conectados y barriles en depósito.
  - Recepción nueva: el trigger registra el movimiento, y una recepción inválida se rechaza con `OM101`.
  - Historial de movimientos.
  - Controles que deben devolver 0 filas, más dos controles del script original.
- **Sección 8, demo del cambio de barril en la canilla 1:** el anterior vuelve a En depósito con su remanente (desde 006), el nuevo queda Conectado, y se registran los movimientos `Desconexion` y `Conexion` con empleado y canilla. También muestra los errores de negocio con su SQLSTATE (incluidos los de 006) y un barril de la semilla que se desconecta y se vuelve a conectar.
- **RLS:**
  - Todas las tablas con RLS y su política.
  - Con el rol `anon`, error de permiso en una tabla, en la vista y en una función.
  - Con `ombu_app` se ven filas y se puede operar el stock.
- Lo que modifica datos (7.4 y la sección 8) va en `BEGIN … ROLLBACK`, así que el archivo no cambia la base.
- **Concurrencia:** necesita dos sesiones. Al final del archivo están los pasos comentados para hacerla a mano.
