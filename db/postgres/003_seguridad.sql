-- =====================================================================
-- 003_seguridad.sql · Módulo de seguridad (base de datos de la etapa 3)
-- ---------------------------------------------------------------------
-- Usuarios con contraseña hasheada, roles, permisos (N:M) y auditoría
-- de accesos. Carga roles y permisos según docs/PLAN_FINAL_PLP3_Ombu.md
-- (sección 5).
--
-- NO crea usuarios ni contraseñas: el administrador inicial se carga en
-- la etapa 3 con la contraseña tomada de una variable de entorno.
-- Re-ejecutable.
-- =====================================================================

SET client_min_messages = warning;

CREATE TABLE IF NOT EXISTS rol (
    id_rol       integer GENERATED ALWAYS AS IDENTITY,
    nombre       varchar(30) NOT NULL,
    descripcion  varchar(200) NULL,
    CONSTRAINT pk_rol PRIMARY KEY (id_rol),
    CONSTRAINT uq_rol_nombre UNIQUE (nombre)
);

CREATE TABLE IF NOT EXISTS permiso (
    id_permiso   integer GENERATED ALWAYS AS IDENTITY,
    codigo       varchar(50) NOT NULL,
    descripcion  varchar(200) NOT NULL,
    CONSTRAINT pk_permiso PRIMARY KEY (id_permiso),
    CONSTRAINT uq_permiso_codigo UNIQUE (codigo)
);

CREATE TABLE IF NOT EXISTS rol_permiso (
    id_rol      integer NOT NULL,
    id_permiso  integer NOT NULL,
    CONSTRAINT pk_rol_permiso PRIMARY KEY (id_rol, id_permiso),
    CONSTRAINT fk_rol_permiso_rol FOREIGN KEY (id_rol) REFERENCES rol (id_rol) ON DELETE CASCADE,
    CONSTRAINT fk_rol_permiso_permiso FOREIGN KEY (id_permiso) REFERENCES permiso (id_permiso) ON DELETE CASCADE
);

-- Un usuario tiene un rol (Usuario.id_rol, según el plan). id_empleado es
-- opcional: la cuenta de una terminal no corresponde a ninguna persona.
CREATE TABLE IF NOT EXISTS usuario (
    id_usuario         integer GENERATED ALWAYS AS IDENTITY,
    nombre             varchar(120) NOT NULL,
    email              varchar(120) NOT NULL,
    password_hash      varchar(255) NOT NULL,
    id_rol             integer NOT NULL,
    id_empleado        integer NULL,
    activo             boolean NOT NULL DEFAULT true,
    intentos_fallidos  smallint NOT NULL DEFAULT 0,
    bloqueado_hasta    timestamptz NULL,
    fecha_alta         timestamptz NOT NULL DEFAULT now(),
    ultimo_acceso      timestamptz NULL,
    CONSTRAINT pk_usuario PRIMARY KEY (id_usuario),
    CONSTRAINT fk_usuario_rol FOREIGN KEY (id_rol) REFERENCES rol (id_rol),
    CONSTRAINT fk_usuario_empleado FOREIGN KEY (id_empleado) REFERENCES empleado (id_empleado),
    CONSTRAINT uq_usuario_empleado UNIQUE (id_empleado),
    CONSTRAINT ck_usuario_intentos CHECK (intentos_fallidos >= 0),
    CONSTRAINT ck_usuario_email CHECK (position('@' IN email) > 1)
);

-- Email único sin distinguir mayúsculas (Ana@x.com = ana@x.com).
CREATE UNIQUE INDEX IF NOT EXISTS uq_usuario_email ON usuario (lower(email));

-- id_usuario es NULL cuando el intento usa un email que no existe;
-- en ese caso queda registrado el email intentado.
CREATE TABLE IF NOT EXISTS auditoria_acceso (
    id_auditoria     bigint GENERATED ALWAYS AS IDENTITY,
    id_usuario       integer NULL,
    email_intentado  varchar(120) NULL,
    accion           varchar(60) NOT NULL,
    recurso          varchar(200) NULL,
    fecha_hora       timestamptz NOT NULL DEFAULT now(),
    ip               varchar(45) NULL,
    resultado        varchar(10) NOT NULL,
    CONSTRAINT pk_auditoria_acceso PRIMARY KEY (id_auditoria),
    CONSTRAINT fk_auditoria_acceso_usuario FOREIGN KEY (id_usuario) REFERENCES usuario (id_usuario),
    CONSTRAINT ck_auditoria_acceso_resultado CHECK (resultado IN ('ok', '401', '403'))
);

CREATE INDEX IF NOT EXISTS ix_auditoria_acceso_usuario_fecha
    ON auditoria_acceso (id_usuario, fecha_hora DESC);

CREATE INDEX IF NOT EXISTS ix_auditoria_acceso_fecha
    ON auditoria_acceso (fecha_hora DESC);

-- ---------------------------------------------------------------------
-- Roles y permisos iniciales (PLAN_FINAL_PLP3_Ombu.md, sección 5)
-- ---------------------------------------------------------------------
-- Conectar, cambiar o ajustar barriles: solo Admin y Encargado (regla del
-- módulo de stock). El Cajero NO opera barriles.
-- Además, sp_cambiar_barril_canilla y sp_ajustar_litros_barril exigen un
-- EMPLEADO con rol Encargado (o Reposición): un usuario Admin que opere
-- stock tiene que estar vinculado (usuario.id_empleado) a un empleado Encargado.

INSERT INTO rol (nombre, descripcion) VALUES
    ('Admin',     'Administración total del sistema'),
    ('Encargado', 'Encargado del local: precios, stock y reportes'),
    ('Cajero',    'Atención: carga de saldo y consulta de stock'),
    ('Terminal',  'Terminal NFC de una canilla (dispositivo, no persona)')
ON CONFLICT (nombre) DO NOTHING;

INSERT INTO permiso (codigo, descripcion) VALUES
    ('usuarios.gestionar',  'Gestionar usuarios y roles'),
    ('precios.cambiar',     'Cambiar precios'),
    ('reportes.ver',        'Ver reportes y auditoría'),
    ('stock.recepcionar',   'Registrar recepción de barriles'),
    ('barriles.operar',     'Conectar, desconectar y reemplazar barriles'),
    ('stock.ajustar',       'Dar de baja o ajustar stock'),
    ('stock.ver',           'Ver stock y movimientos'),
    ('tarjetas.recargar',   'Cargar saldo en tarjetas'),
    ('despachos.operar',    'Autenticar tarjeta y despachar')
ON CONFLICT (codigo) DO NOTHING;

INSERT INTO rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
FROM (VALUES
    ('Admin',     'usuarios.gestionar'),
    ('Admin',     'precios.cambiar'),
    ('Admin',     'reportes.ver'),
    ('Admin',     'stock.recepcionar'),
    ('Admin',     'barriles.operar'),
    ('Admin',     'stock.ajustar'),
    ('Admin',     'stock.ver'),
    ('Admin',     'tarjetas.recargar'),
    ('Encargado', 'precios.cambiar'),
    ('Encargado', 'reportes.ver'),
    ('Encargado', 'stock.recepcionar'),
    ('Encargado', 'barriles.operar'),
    ('Encargado', 'stock.ajustar'),
    ('Encargado', 'stock.ver'),
    ('Encargado', 'tarjetas.recargar'),
    ('Cajero',    'stock.ver'),
    ('Cajero',    'tarjetas.recargar'),
    ('Terminal',  'despachos.operar')
) AS m (rol, permiso)
JOIN rol r     ON r.nombre = m.rol
JOIN permiso p ON p.codigo = m.permiso
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

-- Corrección de la matriz (7/12): el Cajero ya no opera barriles. En una base
-- donde ya se corrió la versión anterior de este script, se quita la asignación.
DELETE FROM rol_permiso rp
USING rol r, permiso p
WHERE rp.id_rol = r.id_rol
  AND rp.id_permiso = p.id_permiso
  AND r.nombre = 'Cajero'
  AND p.codigo = 'barriles.operar';
