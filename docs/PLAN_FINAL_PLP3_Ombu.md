# Plan de trabajo para la mesa final · Cervecería Ombú

**Materia:** Paradigmas y Lenguajes de Programación III (UCP)  
**Equipo:** Luciano Rubén Chesani y Lucrecia Sabrina Mencia  
**Versión:** 6/12/2026  
**Fecha de la mesa:** ____ / ____ / 2026 *(completar)*

---

## 1. Qué pidió el profesor

> «Deben traer implementado el módulo de seguridad, autenticación, roles y permisos, más el módulo de control de stock.»

Son dos módulos, y los dos tienen que estar **funcionando en el sistema desplegado**:

| Módulo | Qué tiene que poder mostrarse en la mesa |
|---|---|
| **Seguridad** | Cada persona entra con su propio usuario y contraseña. Cada usuario tiene un rol, y el sistema solo le deja hacer lo que ese rol permite. Si intenta otra cosa, recibe 401 (no autenticado) o 403 (sin permiso). |
| **Control de stock** | Se registra la mercadería que llega (barriles), se ve qué hay en depósito y qué está conectado, se conecta, desconecta y reemplaza un barril sin escribir IDs a mano, se da de baja, y cada movimiento queda registrado. El sistema avisa cuando el stock está bajo. |

## 2. De dónde partimos

Esto sale del informe AE4 y de la propuesta de inventario del 9/11:

- **Stack:** API Node.js + Express, worker de stock, SQL Server, Redis, RabbitMQ, panel web, Docker Compose y Caddy.
- **Seguridad hoy:** hay un middleware que limita las rutas administrativas y pruebas de 401/403. Pero quedan riesgos declarados en el informe:
  - **tokens compartidos por rol**, sin identidad individual (no se sabe *quién* hizo algo, solo qué rol);
  - el listado de tarjetas es accesible en modo demo;
  - el comprobante PDF es público por identificador, sin control de titularidad;
  - CORS permisivo.
- **Stock hoy:** la API **asigna** un barril que ya existe, lista los no retirados y los da de baja. **No hay alta de barriles** (recepción de mercadería), ni vista de depósito, ni estado para un barril guardado fuera de una canilla, ni reemplazo atómico, ni historial de movimientos. Es lo que falló en la demo con el barril 9.

## 3. Cómo trabajamos con GitHub

Cada etapa se cierra subiéndola a GitHub. La regla es la misma para todas:

1. Se trabaja en una **rama propia de la etapa**: `final/eN-nombre` (por ejemplo, `final/e3-auth-backend`).
2. Commits chicos, con mensaje claro: `feat(auth): login con bcrypt y JWT`.
3. Al terminar, se abre un **Pull Request hacia `develop`**, con la checklist de la etapa copiada en la descripción.
4. **El otro integrante revisa** el PR antes de mergear.
5. Los **tests tienen que pasar** (CI en verde).
6. Merge a `develop` y **tag** de la etapa: `final-e1`, `final-e2`, etc.
7. Al final de todo, `develop` → `main` y tag **`v2.0.0`**.

**Nunca** se suben al repo `.env`, contraseñas, tokens, claves de Supabase ni datos reales. Para eso está `.env.example`, con los nombres de las variables y sin valores.

## 4. Etapas

| # | Etapa | Responsable | Depende de |
|---|---|---|---|
| E0 | Preparación | Los dos | — |
| E1 | Investigación PostgreSQL / Supabase | **Luciano** | E0 |
| E2 | Base de datos: seguridad y stock | **Lucrecia** (seguridad) · **Luciano** (stock) | E1 |
| E3 | Backend del módulo de seguridad | **Lucrecia** | E2 (parte seguridad) |
| E4 | Backend del módulo de stock | **Lucrecia** | SQL de stock de Luciano, E3 |
| E5 | Panel web: login, usuarios y stock | **Lucrecia** (Luciano revisa) | E3, E4 |
| E6 | Pruebas, integración y riesgos pendientes | Los dos | E5 |
| E7 | Despliegue | **Luciano** | E6 |
| E8 | Documentación y defensa | Los dos | E7 |

**Orden acordado:** Lucrecia avanza ya con la parte de seguridad (E2 seguridad, E3 y el login del panel) y la sube a GitHub para que Luciano la revise y pruebe. En paralelo, Luciano resuelve E1 y el SQL de stock de E2 y se lo pasa a Lucrecia, que con eso continúa E4 y las pantallas de stock.

---

### E0 · Preparación

**Objetivo:** que los dos arranquemos desde la misma base y con el alcance acordado.

- [ ] Crear `develop` actualizada desde la última versión entregada (tag `v1.0.0` o la rama del AE4)
- [ ] Confirmar la fecha de la mesa y anotarla arriba
- [ ] Leer juntos este plan y ajustar responsables
- [ ] Acordar los roles y la matriz de permisos de la sección 5
- [ ] Crear en GitHub un issue por etapa (o un Project con columnas Pendiente / En curso / Hecho)
- [ ] Verificar que el proyecto levanta en local con Docker y que los tests actuales pasan
- [ ] **Subir:** issues creados y este plan en `docs/plan-final.md` → tag `final-e0`

### E1 · Investigación PostgreSQL / Supabase *(Luciano)*

**Objetivo:** decidir si conviene migrar de SQL Server a PostgreSQL en Supabase para desplegar más fácil. **Esta decisión va primero**, porque define en qué motor se escribe todo lo demás.

- [ ] Listar todo lo que hoy depende de SQL Server y su equivalente en PostgreSQL:
  - [ ] `WITH (UPDLOCK, ROWLOCK)` → `SELECT … FOR UPDATE`
  - [ ] `IDENTITY` → `GENERATED ALWAYS AS IDENTITY`
  - [ ] Índices únicos filtrados → índices parciales (`CREATE UNIQUE INDEX … WHERE …`)
  - [ ] Triggers T-SQL → función `plpgsql` + `CREATE TRIGGER`
  - [ ] Procedimientos con `TRY/CATCH` → funciones o procedimientos con `EXCEPTION`
  - [ ] Tipos: `DATETIME2`, `NVARCHAR`, `BIT`, `DECIMAL` → `timestamptz`, `text/varchar`, `boolean`, `numeric`
  - [ ] Driver de Node: `mssql` → `pg` (cambian los parámetros `@x` por `$1`)
- [ ] Revisar qué da el plan gratuito de Supabase (límites, pausa por inactividad, conexiones, backups)
- [ ] Definir dónde quedan **Redis y RabbitMQ**, que Supabase no trae (seguir en la VM, servicio gestionado o simplificar)
- [ ] Decidir si el login se hace **propio** (tabla Usuario + bcrypt + JWT) o con **Supabase Auth**. Para la mesa conviene propio, porque es lo que se defiende y se explica; Supabase Auth se puede mencionar como alternativa.
- [ ] Hacer una prueba chica: crear 2 tablas en Supabase y conectar la API a ellas
- [ ] Estimar el tiempo de la migración y compararlo con el tiempo que queda hasta la mesa
- [ ] Escribir la decisión en `docs/decision-base-de-datos.md`: **migramos / no migramos**, por qué, y riesgos
- [ ] **Subir:** documento de decisión y prueba de conexión (sin claves) → tag `final-e1`

> Si no da el tiempo, el plan B es quedarse en SQL Server y desplegar como en el AE4. Los módulos de seguridad y stock no dependen del motor.

### E2 · Base de datos: seguridad y stock

**Objetivo:** que el modelo de datos soporte los dos módulos. Se escribe en el motor elegido en E1, como **migración versionada** (script numerado), no a mano.

**Seguridad:**

- [ ] Tabla `Usuario`: id, nombre, email único, `password_hash`, activo, intentos fallidos, bloqueado hasta, fecha de alta, último acceso
- [ ] Tabla `Rol` y tabla `Permiso` (código, descripción)
- [ ] Tabla `RolPermiso` (N:M) y `Usuario.id_rol` (o `UsuarioRol` si un usuario puede tener varios)
- [ ] Tabla `AuditoriaAcceso`: usuario, acción, fecha, IP, resultado (ok / 401 / 403)
- [ ] Relacionar `Empleado` con `Usuario`, si corresponde
- [ ] Carga inicial: roles, permisos y un usuario administrador (contraseña desde variable de entorno, **no** en el script)

**Stock** *(Luciano)*:

- [ ] Ampliar los estados de `Barril`: `En depósito`, `Conectado`, `Vacío`, `Retirado` (y ajustar el CHECK)
- [ ] Tabla `MovimientoStock`: barril, tipo (ingreso, conexión, desconexión, reemplazo, baja, ajuste), litros antes y después, usuario, fecha, observación
- [ ] Tabla `RecepcionMercaderia` (o `IngresoBarril`): proveedor, fecha, cantidad de barriles, usuario que recibió
- [ ] Stock mínimo por cerveza (columna en `Cerveza` o tabla aparte) para las alertas
- [ ] Mantener el índice único filtrado: un solo barril conectado por canilla
- [ ] Vista o consulta de **stock actual**: litros por cerveza, en canilla y en depósito
- [ ] Datos de prueba sintéticos para la demo (barriles en depósito, uno casi vacío)

**Cierre:**

- [ ] El script corre desde cero sin errores, dos veces seguidas
- [ ] Diagrama actualizado en `docs/`
- [ ] **Subir:** migraciones, datos semilla y diagrama → tag `final-e2`

### E3 · Backend del módulo de seguridad

**Objetivo:** reemplazar los tokens compartidos por rol por usuarios individuales con roles y permisos.

- [ ] `POST /api/auth/login`: valida email y contraseña con **bcrypt** (o argon2) y devuelve un **JWT de acceso corto** (por ejemplo, 15 min)
- [ ] Refresh token (cookie `httpOnly`, `Secure`, `SameSite`) y `POST /api/auth/refresh`
- [ ] `POST /api/auth/logout` (invalida el refresh, por ejemplo en Redis)
- [ ] `GET /api/auth/me`: datos del usuario y sus permisos, para que el panel arme el menú
- [ ] Middleware `autenticar`: lee y valida el JWT → 401 si falta o venció
- [ ] Middleware `autorizar('permiso')`: revisa el permiso del rol → 403 si no lo tiene
- [ ] Aplicar los middlewares a **todas** las rutas, con una lista explícita de las públicas
- [ ] Bloqueo tras varios intentos fallidos y límite de pedidos en el login (rate limit)
- [ ] ABM de usuarios (solo admin): alta, edición, desactivar, asignar rol, resetear contraseña
- [ ] Cambio de la contraseña propia
- [ ] Registrar en `AuditoriaAcceso` los logins y los 403
- [ ] Guardar el usuario que hace cada operación sensible (recarga, cambio de precio, movimiento de stock)
- [ ] Secretos (`JWT_SECRET`, etc.) solo por variables de entorno
- [ ] Tests: login correcto, contraseña mala, usuario bloqueado, token vencido (401), rol sin permiso (403), rol con permiso (200)
- [ ] OpenAPI actualizado con `securitySchemes` y los permisos de cada ruta
- [ ] **Subir:** PR revisado y tests en verde → tag `final-e3`

### E4 · Backend del módulo de stock

**Objetivo:** cerrar el circuito completo del barril, desde que llega hasta que se retira, coordinado con el despacho.

- [ ] `POST /api/stock/recepciones`: alta de uno o varios barriles nuevos → quedan `En depósito`
- [ ] `GET /api/stock/deposito`: barriles disponibles para conectar, con cerveza y litros
- [ ] `POST /api/barriles/:id/conectar`: solo si está `En depósito` y la canilla está libre
- [ ] `POST /api/barriles/:id/desconectar`: vuelve a depósito (si quedan litros) o pasa a `Vacío`
- [ ] `POST /api/canillas/:id/reemplazar`: desconecta el actual y conecta otro **en una sola transacción**
- [ ] `POST /api/barriles/:id/baja`: baja lógica (`Retirado`) con motivo
- [ ] `POST /api/stock/ajustes`: corrección de litros con motivo (solo encargado o admin)
- [ ] Cada operación escribe una fila en `MovimientoStock` con el usuario
- [ ] `GET /api/stock/resumen`: litros por cerveza (en canilla + en depósito) y alerta si está bajo el mínimo
- [ ] `GET /api/stock/movimientos`: historial con filtros por fecha, barril y tipo
- [ ] Bloqueos para que conectar, reemplazar o retirar no choquen con un despacho en curso (mismo criterio que el despacho)
- [ ] Mensajes de error claros: 404 (no existe), 409 (estado inválido o canilla ocupada), 403 (sin permiso)
- [ ] Invalidar la caché de stock y del panel después de cada cambio
- [ ] Permisos de cada ruta según la matriz de la sección 5
- [ ] Tests: recepción, conectar, reemplazar, baja, ajuste, conectar un barril retirado (409), cajero que intenta un ajuste (403), reemplazo mientras se despacha
- [ ] OpenAPI actualizado
- [ ] **Subir:** PR revisado y tests en verde → tag `final-e4`

### E5 · Panel web

**Objetivo:** que todo se pueda hacer desde la pantalla, sin escribir IDs ni tocar la base.

- [ ] Pantalla de **login** y cierre de sesión
- [ ] Menú y botones según los permisos del usuario (lo que no puede hacer, no se muestra)
- [ ] Manejo de 401 (volver al login) y 403 (mensaje «No tenés permiso»)
- [ ] Pantalla de **usuarios** (admin): listar, crear, desactivar, cambiar rol
- [ ] Pantalla de **depósito**: barriles disponibles y botón «Registrar recepción»
- [ ] Pantalla de **canillas**: barril conectado, litros, y acciones conectar / desconectar / reemplazar **eligiendo de una lista**
- [ ] Pantalla de **stock**: resumen por cerveza con alertas de stock bajo
- [ ] Pantalla de **movimientos**: historial con filtros
- [ ] Confirmación antes de las acciones irreversibles (baja, ajuste)
- [ ] **Subir:** PR con capturas de cada pantalla → tag `final-e5`

### E6 · Pruebas, integración y riesgos pendientes

**Objetivo:** que todo funcione junto y cerrar los riesgos de seguridad que dejó declarados el informe.

- [ ] Toda la suite de tests en verde, en local y en CI
- [ ] Prueba de punta a punta: login como cada rol y recorrer lo que puede y lo que no
- [ ] Circuito completo de stock: recepción → conectar → despachar → desconectar → baja, verificando `MovimientoStock`
- [ ] Concurrencia: reemplazar un barril mientras se despacha (no se pierden ni se duplican litros)
- [ ] Cerrar los riesgos del informe:
  - [ ] Tokens compartidos por rol → reemplazados por usuarios individuales (E3)
  - [ ] Listado de tarjetas en modo demo → protegido por permiso
  - [ ] Comprobante PDF público → exige estar autenticado o un enlace firmado
  - [ ] CORS → solo los orígenes propios
- [ ] Revisar que ninguna respuesta ni log muestre contraseñas, hashes ni tokens
- [ ] **Subir:** correcciones y reporte de pruebas en `docs/pruebas-final.md` → tag `final-e6`

### E7 · Despliegue

**Objetivo:** el sistema funcionando en una URL pública el día de la mesa.

- [ ] Base de datos productiva (Supabase o la de siempre, según E1) con las migraciones y datos de demo
- [ ] Variables de entorno cargadas en el servidor (nunca en el repo)
- [ ] API, worker, Redis y RabbitMQ levantados; `/api/health` responde OK
- [ ] HTTPS activo
- [ ] Usuarios de demo, uno por rol, con contraseñas que solo conocemos nosotros
- [ ] Smoke test por la URL pública: login, despacho, recepción, reemplazo, 403
- [ ] Plan B si se cae el despliegue: correr todo en local con Docker y mostrarlo así
- [ ] **Subir:** scripts y guía de despliegue actualizados → merge a `main` y tag **`v2.0.0`**

### E8 · Documentación y defensa

**Objetivo:** llegar a la mesa sabiendo explicar cada decisión.

- [ ] README actualizado: cómo levantar, usuarios de demo (sin contraseñas), módulos nuevos
- [ ] Matriz de roles y permisos en `docs/`
- [ ] Diagramas actualizados: modelo de datos y flujo de login
- [ ] Guion de la demo (5–10 min): login con dos roles distintos, un 403, una recepción, un reemplazo y el historial
- [ ] Preguntas probables y respuestas: por qué JWT, por qué bcrypt, qué es 401 vs 403, cómo se evita la sobreventa, por qué la baja es lógica, por qué Postgres (o por qué no)
- [ ] Ensayo completo de la demo sobre la URL pública
- [ ] **Subir:** documentación final → tag `final-e8`

---

## 5. Roles y permisos (acordado)

| Permiso | Admin | Encargado | Cajero | Terminal (canilla) |
|---|:---:|:---:|:---:|:---:|
| Gestionar usuarios y roles | ✔ | | | |
| Cambiar precios | ✔ | ✔ | | |
| Ver reportes y auditoría | ✔ | ✔ | | |
| Registrar recepción de barriles | ✔ | ✔ | | |
| Conectar, desconectar y reemplazar barriles | ✔ | ✔ | | |
| Dar de baja o ajustar stock | ✔ | ✔ | | |
| Ver stock y movimientos | ✔ | ✔ | ✔ | |
| Cargar saldo en tarjetas | ✔ | ✔ | ✔ | |
| Autenticar tarjeta y despachar | | | | ✔ |

**Decisión (7/12):** conectar, cambiar o ajustar barriles queda **solo para Admin y Encargado**; el Cajero no opera barriles (se adopta la regla del módulo de stock de Luciano). Las funciones de stock de la base (`sp_cambiar_barril_canilla`, `sp_ajustar_litros_barril`) exigen además un **empleado con rol Encargado** (o Reposición): un usuario Admin que opere stock tiene que estar vinculado a un empleado Encargado.

## 6. Riesgos y cómo los manejamos

| Riesgo | Qué hacemos |
|---|---|
| La migración a Postgres lleva más tiempo del que hay | Decidirlo al terminar E1. Si no da, plan B: seguir en SQL Server |
| E3 y E4 tocan las mismas rutas y aparecen conflictos en Git | Mergear E3 primero; E4 parte de `develop` ya con E3 |
| Romper el despacho, que hoy funciona | Correr los tests del despacho en cada PR |
| Subir una clave o el `.env` por error | `.gitignore` revisado y `.env.example` sin valores; si pasa, **rotar** la clave enseguida |
| Supabase pausa el proyecto por inactividad | Entrar unos días antes de la mesa y tener el plan B local |
| Falla la red el día de la mesa | Demo en local con Docker, ya ensayada |

## 7. Resumen de entregas

| Tag | Contenido | Hecho |
|---|---|:---:|
| `final-e0` | Plan, issues, proyecto levantando | ☐ |
| `final-e1` | Decisión PostgreSQL / Supabase | ☐ |
| `final-e2` | Migraciones de seguridad y stock | ☐ |
| `final-e3` | Login, JWT, roles y permisos | ☐ |
| `final-e4` | Circuito completo de stock | ☐ |
| `final-e5` | Panel con login y pantallas de stock | ☐ |
| `final-e6` | Pruebas y riesgos cerrados | ☐ |
| `v2.0.0` | Sistema desplegado | ☐ |
| `final-e8` | Documentación y guion de defensa | ☐ |
