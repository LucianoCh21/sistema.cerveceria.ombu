# Roles y permisos — Cervecería Ombú

Fuente de verdad: las tablas `rol`, `permiso` y `rol_permiso` (carga inicial en
`db/postgres/003_seguridad.sql`). El JWT lleva los permisos del rol al momento del login;
si un Admin cambia el rol o desactiva a un usuario, el servidor cierra sus sesiones y el
próximo refresh ya toma los permisos nuevos.

## Roles

| Rol | Quién es | Para qué |
|-----|----------|----------|
| **Admin** | Persona | Administración total: usuarios, precios, stock y recargas. |
| **Encargado** | Persona | Encargado del local: precios, stock, barriles, reportes y recargas. |
| **Cajero** | Persona | Atención: carga de saldo y consulta de stock. **No opera barriles.** |
| **Terminal** | Dispositivo | Terminal NFC de una canilla: autentica la tarjeta y despacha. |

## Matriz rol × permiso

| Permiso | Descripción | Admin | Encargado | Cajero | Terminal |
|---------|-------------|:-----:|:---------:|:------:|:--------:|
| `usuarios.gestionar` | Gestionar usuarios y roles | ✅ | | | |
| `precios.cambiar` | Cambiar precios | ✅ | ✅ | | |
| `reportes.ver` | Ver reportes y auditoría | ✅ | ✅ | | |
| `stock.recepcionar` | Registrar la recepción de barriles (alta en depósito) | ✅ | ✅ | | |
| `barriles.operar` | Conectar, desconectar y reemplazar barriles; alta, edición y baja de canillas | ✅ | ✅ | | |
| `stock.ajustar` | Ajustar litros de un barril no conectado y retirarlo (baja lógica) | ✅ | ✅ | | |
| `stock.ver` | Ver canillas y barriles, depósito, stock por cerveza y movimientos | ✅ | ✅ | ✅ | |
| `tarjetas.recargar` | Cargar saldo en tarjetas (y ver la lista de tarjetas) | ✅ | ✅ | ✅ | |
| `despachos.operar` | Autenticar tarjeta y despachar | | | | ✅ |

`precios.cambiar` y `reportes.ver` ya existen en la base pero todavía no tienen endpoints:
quedan listos para las próximas etapas. `stock.recepcionar` se usa desde la etapa 4.

## Ruta → permiso

Todo `/api` exige un JWT (`Authorization: Bearer …`) salvo las rutas públicas.
Si la ruta indica varios permisos, alcanza con tener uno.

| Método y ruta | Permiso |
|---------------|---------|
| `GET /api/health` | Pública |
| `POST /api/auth/login` · `/refresh` · `/logout` | Pública (login con rate limit) |
| `GET /api/despachos/:id/comprobante?exp=&firma=` | Pública con **enlace firmado** (HMAC, 15 min) |
| `GET /api/auth/me` · `PUT /api/auth/password` | Cualquier usuario logueado |
| `GET/POST /api/usuarios` · `PATCH /api/usuarios/:id` · `POST /api/usuarios/:id/reset-password` | `usuarios.gestionar` |
| `GET /api/roles` | `usuarios.gestionar` |
| `POST /api/tarjetas/:id/recargas` | `tarjetas.recargar` |
| `GET /api/nfc/tarjetas` | `tarjetas.recargar` |
| `POST /api/nfc/autenticar` · `GET /api/nfc/sesion/:uid` · `GET /api/nfc/formatos` | `despachos.operar` |
| `POST /api/despachos` | `despachos.operar` |
| `GET /api/canillas` · `GET /api/canillas/:id` | `stock.ver` o `despachos.operar` |
| `POST /api/canillas` · `PUT/DELETE /api/canillas/:id` | `barriles.operar` |
| `POST /api/canillas/:id/cambiar-barril` | `barriles.operar` |
| `POST /api/barriles/conectar` · `POST /api/barriles/:id/desconectar` | `barriles.operar` |
| `POST /api/barriles/:id/ajuste` · `DELETE /api/barriles/:id` (retiro) | `stock.ajustar` |
| `GET /api/barriles` · `GET /api/stock/resumen` · `GET /api/stock/deposito` · `GET /api/stock/movimientos` | `stock.ver` |
| `GET /api/stock/catalogo` · `POST /api/stock/recepciones` | `stock.recepcionar` |

La ruta vieja `/api/v1/canillas` se eliminó. Sin token: **401**. Con token pero sin el
permiso: **403** `SIN_PERMISO`, que queda registrado en `auditoria_acceso`.

## Qué ve cada rol en el panel

El cliente arma el menú con los permisos de `/api/auth/me` (lo que no puede hacer, no se
muestra). Es solo comodidad: el servidor valida cada pedido igual.

| Sección | Se muestra con | Admin | Encargado | Cajero | Terminal |
|---------|----------------|:-----:|:---------:|:------:|:--------:|
| Muro de canillas | `stock.ver` | ✅ | ✅ | ✅ | |
| Alta de canilla | `barriles.operar` | ✅ | ✅ | | |
| Canillas y barriles (consulta) | `stock.ver` | ✅ | ✅ | ✅ | |
| Botones "Cambiar / Conectar barril" y "Desconectar" | `barriles.operar` | ✅ | ✅ | | |
| Depósito (consulta) | `stock.ver` | ✅ | ✅ | ✅ | |
| Botón "Registrar recepción" | `stock.recepcionar` | ✅ | ✅ | | |
| Botones "Ajustar" y "Retirar" (con confirmación) | `stock.ajustar` | ✅ | ✅ | | |
| Stock por cerveza (alertas) y Movimientos | `stock.ver` | ✅ | ✅ | ✅ | |
| Lecturas NFC (terminal) | `despachos.operar` | | | | ✅ |
| Recargas de saldo | `tarjetas.recargar` | ✅ | ✅ | ✅ | |
| Usuarios | `usuarios.gestionar` | ✅ | | | |

## Usuarios y empleados

- Las operaciones que dejan rastro de **quién** las hizo toman el empleado del usuario
  logueado (`usuario.id_empleado`), nunca del cuerpo del pedido: recargar saldo y todas las
  operaciones de stock (recepción, conectar, cambiar, desconectar, ajustar y retirar). Un
  usuario sin empleado vinculado recibe **409 `USUARIO_SIN_EMPLEADO`**.
- Cada movimiento de stock guarda además el **usuario** (`movimientostockbarril.id_usuario`):
  la API lo deja en la transacción (`ombu.stock_usuario`) y el trigger lo copia. En los
  despachos queda el usuario Terminal que despachó.
- **Un Admin que opere stock tiene que estar vinculado a un empleado con rol Encargado** (o de
  Reposición): las funciones de stock (`sp_cambiar_barril_canilla`, `sp_ajustar_litros_barril`,
  `sp_desconectar_barril`, `sp_retirar_barril`) lo exigen; si no, **409
  `EMPLEADO_NO_HABILITADO`**. `npm run crear-usuario` crea o vincula ese empleado.
- Un usuario **Terminal** no se vincula a un empleado: es un dispositivo.
- Un Admin no puede cambiar su propio rol ni desactivarse (evita quedarse sin administrador).

## Crear usuarios

Nunca hay contraseñas en el repositorio ni en los seeds. El primer usuario se crea por consola:

```bash
# Desarrollo (con docker compose levantado)
docker compose exec api npm run crear-usuario
# Despliegue
docker compose -p ombu-deploy exec api npm run crear-usuario
```

El script pide nombre, email, rol y contraseña (oculta). Los siguientes usuarios los puede
crear el Admin desde la pantalla **Usuarios**.

## Mejoras futuras

- **Atar cada terminal a su canilla.** Hoy un usuario Terminal puede operar cualquier canilla
  (elige la canilla en pantalla). La mejora es guardar la canilla de cada terminal
  (por ejemplo, `usuario.id_canilla` en una migración nueva) y que `/nfc/autenticar` y
  `/despachos` rechacen otra canilla con 403.
- Endpoints para `precios.cambiar` y `reportes.ver` (incluida la consulta de `auditoria_acceso`).
