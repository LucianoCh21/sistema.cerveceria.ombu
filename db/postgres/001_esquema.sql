-- =====================================================================
-- 001_esquema.sql · Cervecería Ombú · PostgreSQL 16 / Supabase
-- ---------------------------------------------------------------------
-- Traducción de server/db/schema.sql (SQL Server) más las tablas que el
-- sistema crea fuera de ese script (DespachoProcesadoStock, del worker).
--
-- * Nombres SIN comillas: quedan en minúscula, así una consulta como
--   `SELECT * FROM Barril` sigue resolviendo a la tabla barril.
-- * Re-ejecutable: cada tabla se crea con IF NOT EXISTS y sus
--   restricciones van dentro del CREATE TABLE; en una segunda corrida
--   no se duplica nada. Este script NO borra tablas ni datos.
-- * Equivalencias de tipos: IDENTITY -> GENERATED ALWAYS AS IDENTITY,
--   DATETIME/DATETIME2 -> timestamptz, DECIMAL -> numeric,
--   VARCHAR(MAX)/NVARCHAR(MAX) -> text, GETDATE()/SYSDATETIME() -> now().
-- =====================================================================

SET client_min_messages = warning;

-- ---------------------------------------------------------------------
-- Catálogos
-- ---------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS proveedor (
    id_proveedor  integer GENERATED ALWAYS AS IDENTITY,
    nombre        varchar(100) NOT NULL,
    ciudad        varchar(60)  NOT NULL,
    provincia     varchar(60)  NOT NULL,
    telefono      varchar(20)  NOT NULL,
    email         varchar(100) NULL,
    CONSTRAINT pk_proveedor PRIMARY KEY (id_proveedor)
);

CREATE TABLE IF NOT EXISTS estilocerveza (
    id_estilo     integer GENERATED ALWAYS AS IDENTITY,
    nombre        varchar(50) NOT NULL,
    descripcion   text NULL,
    CONSTRAINT pk_estilocerveza PRIMARY KEY (id_estilo),
    CONSTRAINT uq_estilocerveza_nombre UNIQUE (nombre)
);

CREATE TABLE IF NOT EXISTS cerveza (
    id_cerveza    integer GENERATED ALWAYS AS IDENTITY,
    nombre        varchar(100) NOT NULL,
    id_estilo     integer NOT NULL,
    id_proveedor  integer NOT NULL,
    ibu           smallint NOT NULL,
    abv           numeric(4,2) NOT NULL,
    descripcion   text NULL,
    CONSTRAINT pk_cerveza PRIMARY KEY (id_cerveza),
    CONSTRAINT fk_cerveza_estilo FOREIGN KEY (id_estilo) REFERENCES estilocerveza (id_estilo),
    CONSTRAINT fk_cerveza_proveedor FOREIGN KEY (id_proveedor) REFERENCES proveedor (id_proveedor),
    CONSTRAINT ck_cerveza_abv CHECK (abv >= 0.00 AND abv <= 20.00),
    CONSTRAINT ck_cerveza_ibu CHECK (ibu >= 0 AND ibu <= 120)
);

CREATE TABLE IF NOT EXISTS formatoservicio (
    id_formato    integer GENERATED ALWAYS AS IDENTITY,
    nombre        varchar(30) NOT NULL,
    mililitros    smallint NOT NULL,
    CONSTRAINT pk_formatoservicio PRIMARY KEY (id_formato),
    CONSTRAINT ck_formatoservicio_mililitros CHECK (mililitros IN (250, 500, 1000))
);

CREATE TABLE IF NOT EXISTS preciocerveza (
    id_precio     integer GENERATED ALWAYS AS IDENTITY,
    id_cerveza    integer NOT NULL,
    id_formato    integer NOT NULL,
    precio        numeric(10,2) NOT NULL,
    vigente_desde date NOT NULL,
    vigente_hasta date NULL,
    CONSTRAINT pk_preciocerveza PRIMARY KEY (id_precio),
    CONSTRAINT fk_preciocerveza_cerveza FOREIGN KEY (id_cerveza) REFERENCES cerveza (id_cerveza),
    CONSTRAINT fk_preciocerveza_formato FOREIGN KEY (id_formato) REFERENCES formatoservicio (id_formato),
    CONSTRAINT ck_preciocerveza_precio CHECK (precio > 0),
    CONSTRAINT ck_preciocerveza_vigencia CHECK (vigente_hasta IS NULL OR vigente_hasta > vigente_desde),
    CONSTRAINT uq_preciocerveza_inicio UNIQUE (id_cerveza, id_formato, vigente_desde)
);

-- Un solo precio vigente actual por cerveza + formato (índice filtrado -> parcial).
CREATE UNIQUE INDEX IF NOT EXISTS uq_preciocerveza_vigenteactual
    ON preciocerveza (id_cerveza, id_formato)
    WHERE vigente_hasta IS NULL;

-- ---------------------------------------------------------------------
-- Personas y tarjetas
-- ---------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS empleado (
    id_empleado    integer GENERATED ALWAYS AS IDENTITY,
    nombre         varchar(60) NOT NULL,
    apellido       varchar(60) NOT NULL,
    rol            varchar(20) NOT NULL,
    telefono       varchar(20) NULL,
    fecha_ingreso  date NOT NULL,
    CONSTRAINT pk_empleado PRIMARY KEY (id_empleado),
    CONSTRAINT ck_empleado_rol CHECK (rol IN ('Encargado', 'Limpieza', 'Salón', 'Reposición', 'Cajero'))
);

-- Cliente (0,1) <---> (0,N) TarjetaNFC: tarjetanfc.id_cliente admite NULL
-- (tarjeta anónima). Es la cardinalidad buscada, no un error de modelado.
CREATE TABLE IF NOT EXISTS cliente (
    id_cliente  integer GENERATED ALWAYS AS IDENTITY,
    nombre      varchar(60)  NOT NULL,
    apellido    varchar(60)  NOT NULL,
    email       varchar(100) NOT NULL,
    telefono    varchar(20)  NULL,
    CONSTRAINT pk_cliente PRIMARY KEY (id_cliente),
    CONSTRAINT uq_cliente_email UNIQUE (email)
);

CREATE TABLE IF NOT EXISTS tarjetanfc (
    id_tarjeta           varchar(32) NOT NULL,
    id_cliente           integer NULL,
    id_empleado_emision  integer NOT NULL,
    saldo_actual         numeric(10,2) NOT NULL DEFAULT 0.00,
    fecha_alta           date NOT NULL DEFAULT current_date,
    estado               varchar(20) NOT NULL DEFAULT 'Activa',
    CONSTRAINT pk_tarjetanfc PRIMARY KEY (id_tarjeta),
    CONSTRAINT fk_tarjeta_cliente FOREIGN KEY (id_cliente) REFERENCES cliente (id_cliente),
    CONSTRAINT fk_tarjeta_empleado FOREIGN KEY (id_empleado_emision) REFERENCES empleado (id_empleado),
    CONSTRAINT ck_tarjetanfc_estado CHECK (estado IN ('Activa', 'Bloqueada', 'Baja')),
    CONSTRAINT ck_tarjetanfc_saldo CHECK (saldo_actual >= 0)
);

CREATE TABLE IF NOT EXISTS recarga (
    id_recarga   integer GENERATED ALWAYS AS IDENTITY,
    id_tarjeta   varchar(32) NOT NULL,
    id_empleado  integer NOT NULL,
    monto        numeric(10,2) NOT NULL,
    medio_pago   varchar(25) NOT NULL,
    fecha_hora   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_recarga PRIMARY KEY (id_recarga),
    CONSTRAINT fk_recarga_empleado FOREIGN KEY (id_empleado) REFERENCES empleado (id_empleado),
    CONSTRAINT fk_recarga_tarjeta FOREIGN KEY (id_tarjeta) REFERENCES tarjetanfc (id_tarjeta),
    CONSTRAINT ck_recarga_medio_pago CHECK (medio_pago IN ('Efectivo', 'Débito', 'Crédito', 'Transferencia', 'Billetera Virtual')),
    CONSTRAINT ck_recarga_monto CHECK (monto > 0)
);

-- ---------------------------------------------------------------------
-- Canillas y barriles
-- ---------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS canilla (
    id_canilla  integer GENERATED ALWAYS AS IDENTITY,
    numero      integer NOT NULL,
    estado      varchar(20) NOT NULL DEFAULT 'Inactiva',
    fecha_alta  date NOT NULL DEFAULT current_date,
    CONSTRAINT pk_canilla PRIMARY KEY (id_canilla),
    CONSTRAINT uq_canilla_numero UNIQUE (numero),
    CONSTRAINT ck_canilla_estado CHECK (estado IN ('Activa', 'Inactiva', 'Bloqueada', 'Mantenimiento', 'Sin Stock'))
);

-- Versión del sistema (3 estados). 002_stock.sql amplía estados y nulabilidad.
CREATE TABLE IF NOT EXISTS barril (
    id_barril             integer GENERATED ALWAYS AS IDENTITY,
    id_cerveza            integer NOT NULL,
    id_canilla            integer NULL,
    id_empleado_conexion  integer NOT NULL,
    litros_totales        numeric(6,2) NOT NULL,
    litros_restantes      numeric(6,2) NOT NULL,
    fecha_conexion        timestamptz NOT NULL,
    fecha_desconexion     timestamptz NULL,
    estado                varchar(20) NOT NULL,
    CONSTRAINT pk_barril PRIMARY KEY (id_barril),
    CONSTRAINT fk_barril_canilla FOREIGN KEY (id_canilla) REFERENCES canilla (id_canilla),
    CONSTRAINT fk_barril_cerveza FOREIGN KEY (id_cerveza) REFERENCES cerveza (id_cerveza),
    CONSTRAINT fk_barril_empleado FOREIGN KEY (id_empleado_conexion) REFERENCES empleado (id_empleado),
    CONSTRAINT ck_barril_estado CHECK (estado IN ('Conectado', 'Agotado', 'Retirado')),
    CONSTRAINT ck_barril_litros CHECK (litros_totales > 0 AND litros_restantes >= 0 AND litros_restantes <= litros_totales),
    -- La desconexión, si existe, no puede ser anterior a la conexión.
    CONSTRAINT ck_barril_fechas CHECK (fecha_desconexion IS NULL OR fecha_desconexion >= fecha_conexion),
    -- Conectado => tiene canilla y no tiene desconexión; Agotado/Retirado => tiene fecha de baja.
    CONSTRAINT ck_barril_estado_conexion CHECK (
        (estado = 'Conectado' AND id_canilla IS NOT NULL AND fecha_desconexion IS NULL)
        OR (estado IN ('Agotado', 'Retirado') AND fecha_desconexion IS NOT NULL)
    )
);

-- Regla crítica: una canilla tiene a lo sumo UN barril conectado (índice parcial).
-- 002_stock.sql lo recrea con la condición ampliada del módulo de stock.
CREATE UNIQUE INDEX IF NOT EXISTS uq_barril_canilla_conectado
    ON barril (id_canilla)
    WHERE estado = 'Conectado' AND fecha_desconexion IS NULL;

-- ---------------------------------------------------------------------
-- Despachos, outbox e idempotencia del consumidor
-- ---------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS despacho (
    id_despacho          bigint GENERATED ALWAYS AS IDENTITY,
    id_tarjeta           varchar(32) NOT NULL,
    id_canilla           integer NOT NULL,
    id_barril            integer NOT NULL,
    id_formato           integer NOT NULL,
    mililitros_servidos  smallint NOT NULL,
    precio_cobrado       numeric(10,2) NOT NULL,
    monto_compensacion   numeric(10,2) NOT NULL CONSTRAINT df_despacho_montocompensacion DEFAULT 0.00,
    fecha_hora           timestamptz NOT NULL DEFAULT now(),
    estado               varchar(20) NOT NULL,
    CONSTRAINT pk_despacho PRIMARY KEY (id_despacho),
    CONSTRAINT fk_despacho_barril FOREIGN KEY (id_barril) REFERENCES barril (id_barril),
    CONSTRAINT fk_despacho_canilla FOREIGN KEY (id_canilla) REFERENCES canilla (id_canilla),
    CONSTRAINT fk_despacho_formato FOREIGN KEY (id_formato) REFERENCES formatoservicio (id_formato),
    CONSTRAINT fk_despacho_tarjeta FOREIGN KEY (id_tarjeta) REFERENCES tarjetanfc (id_tarjeta),
    CONSTRAINT ck_despacho_estado CHECK (estado IN ('Exitoso', 'Fallido-Stock', 'Fallido-Saldo', 'Fallido-Hardware')),
    -- >= 0 para poder registrar 'Fallido-Saldo' (rechazo previo a abrir la válvula).
    CONSTRAINT ck_despacho_mlservidos CHECK (mililitros_servidos >= 0),
    CONSTRAINT ck_despacho_montos CHECK (precio_cobrado >= 0 AND monto_compensacion >= 0),
    CONSTRAINT ck_despacho_coherencia_estado CHECK (
        (estado = 'Exitoso' AND mililitros_servidos > 0 AND precio_cobrado > 0 AND monto_compensacion = 0)
        OR (estado = 'Fallido-Saldo' AND mililitros_servidos = 0 AND precio_cobrado = 0 AND monto_compensacion = 0)
        OR (estado IN ('Fallido-Hardware', 'Fallido-Stock') AND mililitros_servidos >= 0 AND monto_compensacion >= 0)
    )
);

-- Outbox transaccional: el evento se inserta en la misma transacción que el despacho.
-- payload queda como text (la API guarda JSON.stringify) para no cambiar el contrato.
CREATE TABLE IF NOT EXISTS eventooutbox (
    id_evento     bigint GENERATED ALWAYS AS IDENTITY,
    tipo          varchar(60) NOT NULL,
    payload       text NOT NULL,
    creado_en     timestamptz NOT NULL CONSTRAINT df_eventooutbox_creadoen DEFAULT now(),
    publicado_en  timestamptz NULL,
    intentos      integer NOT NULL CONSTRAINT df_eventooutbox_intentos DEFAULT 0,
    CONSTRAINT pk_eventooutbox PRIMARY KEY (id_evento)
);

CREATE INDEX IF NOT EXISTS ix_outbox_pendientes
    ON eventooutbox (publicado_en)
    WHERE publicado_en IS NULL;

-- Idempotencia del consumidor de stock (antes la creaba server/workers/stockConsumer.js).
CREATE TABLE IF NOT EXISTS despachoprocesadostock (
    id_despacho      bigint NOT NULL,
    fecha_procesado  timestamptz NULL DEFAULT now(),
    CONSTRAINT pk_despachoprocesadostock PRIMARY KEY (id_despacho)
);
