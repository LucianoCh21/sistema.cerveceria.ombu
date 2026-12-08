-- =====================================================================
-- 002_stock.sql · Módulo de stock de cerveza en barriles (PostgreSQL)
-- ---------------------------------------------------------------------
-- Adaptación de la PARTE 4 de OmbuDB_script_integral_stock_final.sql
-- (Luciano, secciones 4.1 a 4.6) al esquema del sistema (001_esquema.sql).
--
-- Traducciones aplicadas:
--   SESSION_CONTEXT(N'ombu_stock_x')   -> current_setting('ombu.stock_x', true)
--   sp_set_session_context             -> set_config('ombu.stock_x', valor, true)
--                                         (true = solo dura la transacción)
--   WITH (UPDLOCK, HOLDLOCK)           -> SELECT ... FOR UPDATE
--   THROW 501xx, 'mensaje'             -> RAISE EXCEPTION 'mensaje'
--                                         USING ERRCODE = 'OM1xx' (mismo número)
--   Procedimientos con TRY/CATCH       -> funciones PL/pgSQL (atómicas: si
--                                         fallan, se revierte todo lo que hicieron)
--   Triggers con inserted/deleted      -> triggers de fila con OLD/NEW
--
-- No se incluye 4.7 (sp_RegistrarDespacho): en el sistema el despacho lo
-- hace la API (despachoService) dentro de su propia transacción.
--
-- Re-ejecutable: no borra datos; las restricciones del barril se
-- reemplazan por su versión ampliada.
-- =====================================================================

SET client_min_messages = warning;

-- =====================================================================
-- 4.1. Ampliación de Cerveza y Barril
-- =====================================================================

-- Umbral de reposición por cerveza (por defecto 30 L). Los umbrales
-- diferenciados de cada cerveza se cargan con los datos, en 004_datos.sql.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'cerveza' AND column_name = 'stock_minimo_litros'
    ) THEN
        ALTER TABLE cerveza
            ADD COLUMN stock_minimo_litros numeric(7,2) NOT NULL
            CONSTRAINT df_cerveza_stockminimo DEFAULT 30.00;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_cerveza_stockminimo') THEN
        ALTER TABLE cerveza
            ADD CONSTRAINT ck_cerveza_stockminimo CHECK (stock_minimo_litros >= 0);
    END IF;
END $$;

-- En depósito no hay canilla ni datos de conexión. Los barriles históricos
-- conservan sus datos de conexión/desconexión.
ALTER TABLE barril ALTER COLUMN id_empleado_conexion DROP NOT NULL;
ALTER TABLE barril ALTER COLUMN fecha_conexion DROP NOT NULL;

-- Se amplía el catálogo de estados sin eliminar el estado histórico Agotado
-- (la API actual sigue marcando 'Agotado' cuando un despacho vacía el barril).
ALTER TABLE barril
    DROP CONSTRAINT IF EXISTS ck_barril_estado,
    ADD CONSTRAINT ck_barril_estado
        CHECK (estado IN ('En depósito', 'Conectado', 'Vacío', 'Retirado', 'Agotado'));

ALTER TABLE barril
    DROP CONSTRAINT IF EXISTS ck_barril_estado_conexion,
    ADD CONSTRAINT ck_barril_estado_conexion CHECK (
        (
            estado = 'Conectado'
            AND id_canilla IS NOT NULL
            AND id_empleado_conexion IS NOT NULL
            AND fecha_conexion IS NOT NULL
            AND fecha_desconexion IS NULL
        )
        OR
        (
            estado = 'En depósito'
            AND id_canilla IS NULL
            AND id_empleado_conexion IS NULL
            AND fecha_conexion IS NULL
            AND fecha_desconexion IS NULL
        )
        OR
        (
            estado IN ('Vacío', 'Retirado', 'Agotado')
            AND (
                (
                    id_canilla IS NULL
                    AND id_empleado_conexion IS NULL
                    AND fecha_conexion IS NULL
                    AND fecha_desconexion IS NULL
                )
                OR
                (
                    fecha_conexion IS NOT NULL
                    AND fecha_desconexion IS NOT NULL
                    AND fecha_desconexion >= fecha_conexion
                )
            )
        )
    );

ALTER TABLE barril
    DROP CONSTRAINT IF EXISTS ck_barril_fechas,
    ADD CONSTRAINT ck_barril_fechas CHECK (
        fecha_conexion IS NULL
        OR fecha_desconexion IS NULL
        OR fecha_desconexion >= fecha_conexion
    );

-- Unicidad de conexión activa, explicitando que solo aplica a canillas no nulas.
-- Se recrea solo si todavía tiene la definición de 001.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = current_schema()
          AND indexname = 'uq_barril_canilla_conectado'
          AND indexdef LIKE '%id_canilla IS NOT NULL%'
    ) THEN
        DROP INDEX IF EXISTS uq_barril_canilla_conectado;
        CREATE UNIQUE INDEX uq_barril_canilla_conectado
            ON barril (id_canilla)
            WHERE estado = 'Conectado'
              AND id_canilla IS NOT NULL
              AND fecha_desconexion IS NULL;
    END IF;
END $$;

-- Clave candidata compuesta: asegura que el id_cerveza de un movimiento
-- corresponda al barril referenciado.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_barril_idcerveza') THEN
        ALTER TABLE barril ADD CONSTRAINT uq_barril_idcerveza UNIQUE (id_barril, id_cerveza);
    END IF;
END $$;

-- =====================================================================
-- 4.2. Tablas de recepción y trazabilidad
-- =====================================================================

CREATE TABLE IF NOT EXISTS recepcionbarriles (
    id_recepcion     integer GENERATED ALWAYS AS IDENTITY,
    id_proveedor     integer NOT NULL,
    id_empleado      integer NOT NULL,
    fecha_recepcion  timestamptz(0) NOT NULL CONSTRAINT df_recepcionbarriles_fecha DEFAULT now(),
    numero_remito    varchar(40) NOT NULL,
    observaciones    varchar(250) NULL,
    estado           varchar(15) NOT NULL CONSTRAINT df_recepcionbarriles_estado DEFAULT 'Recibida',
    CONSTRAINT pk_recepcionbarriles PRIMARY KEY (id_recepcion),
    CONSTRAINT fk_recepcionbarriles_proveedor FOREIGN KEY (id_proveedor) REFERENCES proveedor (id_proveedor),
    CONSTRAINT fk_recepcionbarriles_empleado FOREIGN KEY (id_empleado) REFERENCES empleado (id_empleado),
    CONSTRAINT uq_recepcionbarriles_proveedor_remito UNIQUE (id_proveedor, numero_remito),
    CONSTRAINT ck_recepcionbarriles_estado CHECK (estado IN ('Recibida', 'Anulada'))
);

CREATE TABLE IF NOT EXISTS detallerecepcionbarril (
    id_detalle        bigint GENERATED ALWAYS AS IDENTITY,
    id_recepcion      integer NOT NULL,
    id_barril         integer NOT NULL,
    litros_recibidos  numeric(6,2) NOT NULL,
    lote_proveedor    varchar(60) NULL,
    CONSTRAINT pk_detallerecepcionbarril PRIMARY KEY (id_detalle),
    CONSTRAINT fk_detallerecepcionbarril_recepcion FOREIGN KEY (id_recepcion) REFERENCES recepcionbarriles (id_recepcion),
    CONSTRAINT fk_detallerecepcionbarril_barril FOREIGN KEY (id_barril) REFERENCES barril (id_barril),
    CONSTRAINT uq_detallerecepcionbarril_barril UNIQUE (id_barril),
    CONSTRAINT ck_detallerecepcionbarril_litros CHECK (litros_recibidos > 0)
);

CREATE TABLE IF NOT EXISTS movimientostockbarril (
    id_movimiento    bigint GENERATED ALWAYS AS IDENTITY,
    id_barril        integer NOT NULL,
    id_cerveza       integer NOT NULL,
    tipo_movimiento  varchar(20) NOT NULL,
    litros_antes     numeric(6,2) NOT NULL,
    litros_despues   numeric(6,2) NOT NULL,
    delta_litros     numeric(7,2) NOT NULL,
    id_canilla       integer NULL,
    id_empleado      integer NULL,
    id_recepcion     integer NULL,
    id_despacho      bigint NULL,
    fecha_hora       timestamptz(0) NOT NULL CONSTRAINT df_movimientostockbarril_fecha DEFAULT now(),
    motivo           varchar(250) NOT NULL,
    estado_anterior  varchar(20) NULL,
    estado_nuevo     varchar(20) NULL,
    CONSTRAINT pk_movimientostockbarril PRIMARY KEY (id_movimiento),
    CONSTRAINT fk_movimientostockbarril_barril_cerveza FOREIGN KEY (id_barril, id_cerveza) REFERENCES barril (id_barril, id_cerveza),
    CONSTRAINT fk_movimientostockbarril_cerveza FOREIGN KEY (id_cerveza) REFERENCES cerveza (id_cerveza),
    CONSTRAINT fk_movimientostockbarril_canilla FOREIGN KEY (id_canilla) REFERENCES canilla (id_canilla),
    CONSTRAINT fk_movimientostockbarril_empleado FOREIGN KEY (id_empleado) REFERENCES empleado (id_empleado),
    CONSTRAINT fk_movimientostockbarril_recepcion FOREIGN KEY (id_recepcion) REFERENCES recepcionbarriles (id_recepcion),
    CONSTRAINT fk_movimientostockbarril_despacho FOREIGN KEY (id_despacho) REFERENCES despacho (id_despacho),
    CONSTRAINT ck_movimientostockbarril_tipo CHECK (tipo_movimiento IN (
        'SaldoInicial', 'Recepcion', 'Ajuste', 'Conexion',
        'Desconexion', 'Despacho', 'Retiro', 'Vaciamiento'
    )),
    CONSTRAINT ck_movimientostockbarril_litros CHECK (litros_antes >= 0 AND litros_despues >= 0),
    CONSTRAINT ck_movimientostockbarril_delta CHECK (delta_litros = litros_despues - litros_antes)
);

CREATE INDEX IF NOT EXISTS ix_recepcionbarriles_proveedor_fecha
    ON recepcionbarriles (id_proveedor, fecha_recepcion DESC);

CREATE INDEX IF NOT EXISTS ix_detallerecepcionbarril_recepcion
    ON detallerecepcionbarril (id_recepcion);

CREATE INDEX IF NOT EXISTS ix_movimientostockbarril_barril_fecha
    ON movimientostockbarril (id_barril, fecha_hora DESC)
    INCLUDE (tipo_movimiento, litros_antes, litros_despues, delta_litros, id_canilla);

CREATE INDEX IF NOT EXISTS ix_movimientostockbarril_cerveza_fecha
    ON movimientostockbarril (id_cerveza, fecha_hora DESC);

CREATE UNIQUE INDEX IF NOT EXISTS ux_movimientostockbarril_despacho
    ON movimientostockbarril (id_despacho)
    WHERE id_despacho IS NOT NULL;

-- =====================================================================
-- Contexto de la operación de stock (reemplazo de SESSION_CONTEXT)
-- =====================================================================
-- Claves usadas: ombu.stock_tipo, ombu.stock_empleado, ombu.stock_canilla,
-- ombu.stock_despacho, ombu.stock_recepcion, ombu.stock_motivo.
-- set_config(..., true) las deja vivas solo hasta el fin de la transacción.
-- Una clave "limpiada" queda como '' y por eso se lee con NULLIF.

CREATE OR REPLACE FUNCTION fn_stock_ctx(p_clave text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('ombu.stock_' || p_clave, true), '');
$$;

CREATE OR REPLACE FUNCTION fn_stock_ctx_set(
    p_tipo       text,
    p_empleado   integer,
    p_canilla    integer,
    p_despacho   bigint,
    p_recepcion  integer,
    p_motivo     text
)
RETURNS void
LANGUAGE sql
AS $$
    SELECT
        set_config('ombu.stock_tipo',      COALESCE(p_tipo, ''), true),
        set_config('ombu.stock_empleado',  COALESCE(p_empleado::text, ''), true),
        set_config('ombu.stock_canilla',   COALESCE(p_canilla::text, ''), true),
        set_config('ombu.stock_despacho',  COALESCE(p_despacho::text, ''), true),
        set_config('ombu.stock_recepcion', COALESCE(p_recepcion::text, ''), true),
        set_config('ombu.stock_motivo',    COALESCE(p_motivo, ''), true);
$$;

-- =====================================================================
-- 4.3. Triggers de auditoría del stock
-- =====================================================================

-- Audita cualquier cambio de litros, estado o conexión de un barril.
-- Las funciones de stock informan el contexto exacto (tipo, empleado,
-- canilla, despacho, motivo). Un UPDATE directo también queda registrado.
CREATE OR REPLACE FUNCTION fn_trg_barril_auditar_stock()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_tipo         varchar(20)  := fn_stock_ctx('tipo');
    v_id_empleado  integer      := fn_stock_ctx('empleado')::integer;
    v_id_canilla   integer      := fn_stock_ctx('canilla')::integer;
    v_id_despacho  bigint       := fn_stock_ctx('despacho')::bigint;
    v_id_recepcion integer      := fn_stock_ctx('recepcion')::integer;
    v_motivo       varchar(250) := fn_stock_ctx('motivo');
BEGIN
    IF NEW.litros_restantes     IS DISTINCT FROM OLD.litros_restantes
       OR NEW.estado               IS DISTINCT FROM OLD.estado
       OR NEW.id_canilla           IS DISTINCT FROM OLD.id_canilla
       OR NEW.id_empleado_conexion IS DISTINCT FROM OLD.id_empleado_conexion
       OR NEW.fecha_conexion       IS DISTINCT FROM OLD.fecha_conexion
       OR NEW.fecha_desconexion    IS DISTINCT FROM OLD.fecha_desconexion
       OR NEW.id_cerveza           IS DISTINCT FROM OLD.id_cerveza
    THEN
        INSERT INTO movimientostockbarril (
            id_barril, id_cerveza, tipo_movimiento,
            litros_antes, litros_despues, delta_litros,
            id_canilla, id_empleado, id_recepcion, id_despacho,
            fecha_hora, motivo, estado_anterior, estado_nuevo
        )
        VALUES (
            NEW.id_barril,
            NEW.id_cerveza,
            COALESCE(
                v_tipo,
                CASE
                    WHEN OLD.litros_restantes <> NEW.litros_restantes THEN 'Ajuste'
                    WHEN OLD.estado <> NEW.estado AND NEW.estado = 'Conectado' THEN 'Conexion'
                    WHEN OLD.estado = 'Conectado' AND NEW.estado IN ('Vacío', 'Retirado', 'Agotado')
                        THEN CASE WHEN NEW.litros_restantes = 0 THEN 'Vaciamiento' ELSE 'Desconexion' END
                    WHEN NEW.estado = 'Retirado' THEN 'Retiro'
                    WHEN NEW.estado IN ('Vacío', 'Agotado') THEN 'Vaciamiento'
                    ELSE 'Ajuste'
                END
            ),
            OLD.litros_restantes,
            NEW.litros_restantes,
            NEW.litros_restantes - OLD.litros_restantes,
            CASE WHEN v_tipo IS NOT NULL THEN v_id_canilla
                 ELSE COALESCE(NEW.id_canilla, OLD.id_canilla) END,
            CASE WHEN v_tipo IS NOT NULL THEN v_id_empleado
                 ELSE COALESCE(NEW.id_empleado_conexion, OLD.id_empleado_conexion) END,
            v_id_recepcion,
            v_id_despacho,
            clock_timestamp(),
            COALESCE(v_motivo, 'Actualización de barril registrada automáticamente.'),
            OLD.estado,
            NEW.estado
        );
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER trg_barril_auditar_stock
    AFTER UPDATE ON barril
    FOR EACH ROW
    EXECUTE FUNCTION fn_trg_barril_auditar_stock();

-- Una línea de detalle confirma la recepción de un barril y registra
-- automáticamente la entrada de sus litros al stock.
CREATE OR REPLACE FUNCTION fn_trg_detallerecepcionbarril_registrar_movimiento()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    r  recepcionbarriles%ROWTYPE;
    b  barril%ROWTYPE;
    v_id_proveedor_cerveza integer;
BEGIN
    SELECT * INTO r FROM recepcionbarriles WHERE id_recepcion = NEW.id_recepcion;
    SELECT * INTO b FROM barril WHERE id_barril = NEW.id_barril;
    SELECT id_proveedor INTO v_id_proveedor_cerveza FROM cerveza WHERE id_cerveza = b.id_cerveza;

    IF r.estado <> 'Recibida'
       OR v_id_proveedor_cerveza <> r.id_proveedor
       OR b.estado <> 'En depósito'
       OR b.id_canilla IS NOT NULL
       OR b.id_empleado_conexion IS NOT NULL
       OR b.fecha_conexion IS NOT NULL
       OR b.fecha_desconexion IS NOT NULL
       OR b.litros_totales <> NEW.litros_recibidos
       OR b.litros_restantes <> NEW.litros_recibidos
    THEN
        RAISE EXCEPTION 'La recepción requiere un barril en depósito, completo y del proveedor de la cerveza.'
            USING ERRCODE = 'OM101';
    END IF;

    INSERT INTO movimientostockbarril (
        id_barril, id_cerveza, tipo_movimiento,
        litros_antes, litros_despues, delta_litros,
        id_canilla, id_empleado, id_recepcion, id_despacho,
        fecha_hora, motivo, estado_anterior, estado_nuevo
    )
    VALUES (
        b.id_barril, b.id_cerveza, 'Recepcion',
        0.00, NEW.litros_recibidos, NEW.litros_recibidos,
        NULL, r.id_empleado, r.id_recepcion, NULL,
        r.fecha_recepcion,
        'Recepción de barril. Remito ' || r.numero_remito || '.',
        NULL, b.estado
    );

    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER trg_detallerecepcionbarril_registrar_movimiento
    AFTER INSERT ON detallerecepcionbarril
    FOR EACH ROW
    EXECUTE FUNCTION fn_trg_detallerecepcionbarril_registrar_movimiento();

-- =====================================================================
-- 4.4. Vista de stock por cerveza
-- =====================================================================

-- security_invoker: la vista respeta los permisos y el RLS de quien la consulta
-- (sin esto, Supabase la marca como "security definer view").
CREATE OR REPLACE VIEW vw_stock_cervezas
WITH (security_invoker = true) AS
WITH stock AS (
    SELECT
        b.id_cerveza,
        SUM(CASE WHEN b.estado = 'En depósito' THEN b.litros_restantes ELSE 0 END) AS litros_en_deposito,
        SUM(CASE WHEN b.estado = 'Conectado' THEN b.litros_restantes ELSE 0 END) AS litros_conectados,
        SUM(CASE WHEN b.estado IN ('En depósito', 'Conectado') THEN b.litros_restantes ELSE 0 END) AS litros_disponibles,
        SUM(CASE WHEN b.estado = 'En depósito' THEN 1 ELSE 0 END) AS barriles_en_deposito,
        SUM(CASE WHEN b.estado = 'Conectado' THEN 1 ELSE 0 END) AS barriles_conectados,
        SUM(CASE WHEN b.estado = 'Vacío' THEN 1 ELSE 0 END) AS barriles_vacios,
        SUM(CASE WHEN b.estado = 'Agotado' THEN 1 ELSE 0 END) AS barriles_agotados_legacy,
        SUM(CASE WHEN b.estado = 'Retirado' THEN 1 ELSE 0 END) AS barriles_retirados
    FROM barril b
    GROUP BY b.id_cerveza
)
SELECT
    c.id_cerveza,
    c.nombre AS cerveza,
    e.nombre AS estilo,
    c.stock_minimo_litros,
    COALESCE(s.litros_en_deposito, 0.00) AS litros_en_deposito,
    COALESCE(s.litros_conectados, 0.00) AS litros_conectados,
    COALESCE(s.litros_disponibles, 0.00) AS litros_disponibles,
    COALESCE(s.barriles_en_deposito, 0) AS barriles_en_deposito,
    COALESCE(s.barriles_conectados, 0) AS barriles_conectados,
    COALESCE(s.barriles_vacios, 0) AS barriles_vacios,
    COALESCE(s.barriles_agotados_legacy, 0) AS barriles_agotados_legacy,
    COALESCE(s.barriles_retirados, 0) AS barriles_retirados,
    CASE
        WHEN COALESCE(s.litros_disponibles, 0.00) = 0 THEN 'SIN STOCK'
        WHEN COALESCE(s.litros_disponibles, 0.00) <= c.stock_minimo_litros THEN 'STOCK BAJO'
        ELSE 'DISPONIBLE'
    END AS alerta_stock
FROM cerveza c
JOIN estilocerveza e ON e.id_estilo = c.id_estilo
LEFT JOIN stock s ON s.id_cerveza = c.id_cerveza;

-- =====================================================================
-- 4.5. Ajustar litros de un barril NO conectado
-- =====================================================================

CREATE OR REPLACE FUNCTION sp_ajustar_litros_barril(
    p_id_barril      integer,
    p_litros_nuevos  numeric(6,2),
    p_id_empleado    integer,
    p_motivo         varchar(250),
    p_estado_nuevo   varchar(20) DEFAULT NULL
)
RETURNS TABLE (
    id_barril        integer,
    litros_antes     numeric(6,2),
    litros_despues   numeric(6,2),
    delta_litros     numeric(7,2),
    estado_anterior  varchar(20),
    estado_nuevo     varchar(20),
    resultado        text
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
    v_barril       barril%ROWTYPE;
    v_estado_final varchar(20);
    v_tipo         varchar(20);
    v_fecha        timestamptz := clock_timestamp();
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM empleado e
        WHERE e.id_empleado = p_id_empleado
          AND e.rol IN ('Encargado', 'Reposición')
    ) THEN
        RAISE EXCEPTION 'El empleado no existe o no está habilitado para operar stock.' USING ERRCODE = 'OM110';
    END IF;

    IF p_motivo IS NULL OR length(btrim(p_motivo)) = 0 THEN
        RAISE EXCEPTION 'Debe indicar el motivo del ajuste.' USING ERRCODE = 'OM111';
    END IF;

    SELECT * INTO v_barril
    FROM barril b
    WHERE b.id_barril = p_id_barril
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'El barril indicado no existe.' USING ERRCODE = 'OM112';
    END IF;

    IF v_barril.estado = 'Conectado' THEN
        RAISE EXCEPTION 'No se puede ajustar manualmente un barril conectado. Use el procedimiento de despacho.' USING ERRCODE = 'OM113';
    END IF;

    IF p_litros_nuevos IS NULL OR p_litros_nuevos < 0 OR p_litros_nuevos > v_barril.litros_totales THEN
        RAISE EXCEPTION 'Los litros nuevos deben estar entre cero y la capacidad total del barril.' USING ERRCODE = 'OM114';
    END IF;

    v_estado_final := COALESCE(
        p_estado_nuevo,
        CASE WHEN p_litros_nuevos = 0 THEN 'Vacío' ELSE v_barril.estado END
    );

    IF v_estado_final NOT IN ('En depósito', 'Vacío', 'Retirado', 'Agotado') THEN
        RAISE EXCEPTION 'El estado solicitado no es válido para un ajuste de barril desconectado.' USING ERRCODE = 'OM115';
    END IF;

    IF p_litros_nuevos = 0 AND v_estado_final NOT IN ('Vacío', 'Agotado') THEN
        RAISE EXCEPTION 'Un barril sin litros debe quedar en estado Vacío o Agotado.' USING ERRCODE = 'OM116';
    END IF;

    IF v_estado_final IN ('Vacío', 'Agotado') AND p_litros_nuevos <> 0 THEN
        RAISE EXCEPTION 'Un barril Vacío o Agotado no puede conservar litros.' USING ERRCODE = 'OM117';
    END IF;

    IF v_estado_final = 'En depósito' AND (
           v_barril.id_canilla IS NOT NULL
        OR v_barril.id_empleado_conexion IS NOT NULL
        OR v_barril.fecha_conexion IS NOT NULL
        OR v_barril.fecha_desconexion IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Para volver a En depósito deben estar vacíos los datos de conexión.' USING ERRCODE = 'OM118';
    END IF;

    IF p_litros_nuevos = v_barril.litros_restantes AND v_estado_final = v_barril.estado THEN
        RAISE EXCEPTION 'El ajuste no produce ningún cambio.' USING ERRCODE = 'OM119';
    END IF;

    v_tipo := CASE
        WHEN v_estado_final IN ('Vacío', 'Agotado') THEN 'Vaciamiento'
        WHEN v_estado_final = 'Retirado' AND v_barril.estado <> 'Retirado' THEN 'Retiro'
        ELSE 'Ajuste'
    END;

    PERFORM fn_stock_ctx_set(v_tipo, p_id_empleado, v_barril.id_canilla, NULL, NULL, p_motivo);

    UPDATE barril b
    SET litros_restantes = p_litros_nuevos,
        estado = v_estado_final,
        fecha_desconexion = CASE
            WHEN v_estado_final IN ('Vacío', 'Retirado', 'Agotado') AND b.fecha_conexion IS NOT NULL
                THEN COALESCE(b.fecha_desconexion, v_fecha)
            ELSE b.fecha_desconexion
        END
    WHERE b.id_barril = p_id_barril;

    PERFORM fn_stock_ctx_set(NULL, NULL, NULL, NULL, NULL, NULL);

    RETURN QUERY SELECT
        p_id_barril,
        v_barril.litros_restantes,
        p_litros_nuevos,
        (p_litros_nuevos - v_barril.litros_restantes)::numeric(7,2),
        v_barril.estado,
        v_estado_final,
        'Ajuste registrado y auditado'::text;
END;
$$;

-- =====================================================================
-- 4.6. Cambiar el barril de una canilla
-- =====================================================================
-- La fila de la canilla se bloquea con FOR UPDATE: dos cambios sobre la
-- misma canilla se ejecutan uno detrás del otro, nunca a la vez.

CREATE OR REPLACE FUNCTION sp_cambiar_barril_canilla(
    p_id_canilla       integer,
    p_id_barril_nuevo  integer,
    p_id_empleado      integer,
    p_motivo           varchar(250) DEFAULT 'Cambio de barril'
)
RETURNS TABLE (
    id_canilla          integer,
    id_barril_anterior  integer,
    id_barril_nuevo     integer,
    cerveza_conectada   varchar(100),
    litros_restantes    numeric(6,2),
    estado_barril       varchar(20),
    estado_canilla      varchar(20),
    resultado           text
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
    v_estado_canilla      varchar(20);
    v_id_barril_anterior  integer;
    v_litros_anterior     numeric(6,2);
    v_litros_nuevo        numeric(6,2);
    v_estado_nuevo        varchar(20);
    v_tipo_anterior       varchar(20);
    v_filas               integer;
    -- clock_timestamp(): hora real del cambio, no la del inicio de la transacción.
    v_fecha               timestamptz := clock_timestamp();
BEGIN
    SELECT c.estado INTO v_estado_canilla
    FROM canilla c
    WHERE c.id_canilla = p_id_canilla
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La canilla indicada no existe.' USING ERRCODE = 'OM120';
    END IF;

    IF v_estado_canilla NOT IN ('Activa', 'Sin Stock') THEN
        RAISE EXCEPTION 'La canilla debe estar Activa o Sin Stock para realizar el cambio.' USING ERRCODE = 'OM121';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM empleado e
        WHERE e.id_empleado = p_id_empleado
          AND e.rol IN ('Encargado', 'Reposición')
    ) THEN
        RAISE EXCEPTION 'El empleado no existe o no está habilitado para conectar barriles.' USING ERRCODE = 'OM122';
    END IF;

    IF p_motivo IS NULL OR length(btrim(p_motivo)) = 0 THEN
        RAISE EXCEPTION 'Debe indicar el motivo del cambio de barril.' USING ERRCODE = 'OM123';
    END IF;

    SELECT b.id_barril, b.litros_restantes
    INTO v_id_barril_anterior, v_litros_anterior
    FROM barril b
    WHERE b.id_canilla = p_id_canilla
      AND b.estado = 'Conectado'
      AND b.fecha_desconexion IS NULL
    FOR UPDATE;

    SELECT b.litros_restantes, b.estado
    INTO v_litros_nuevo, v_estado_nuevo
    FROM barril b
    WHERE b.id_barril = p_id_barril_nuevo
    FOR UPDATE;

    IF v_estado_nuevo IS NULL THEN
        RAISE EXCEPTION 'El barril nuevo no existe.' USING ERRCODE = 'OM124';
    END IF;

    IF v_id_barril_anterior = p_id_barril_nuevo THEN
        RAISE EXCEPTION 'El barril nuevo ya es el barril conectado.' USING ERRCODE = 'OM125';
    END IF;

    IF v_estado_nuevo <> 'En depósito' OR v_litros_nuevo <= 0 THEN
        RAISE EXCEPTION 'Solo se puede conectar un barril En depósito con litros disponibles.' USING ERRCODE = 'OM126';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM detallerecepcionbarril d WHERE d.id_barril = p_id_barril_nuevo) THEN
        RAISE EXCEPTION 'El barril nuevo no tiene una recepción registrada.' USING ERRCODE = 'OM127';
    END IF;

    -- Desconectar el anterior: con litros queda Retirado; en cero, Vacío.
    IF v_id_barril_anterior IS NOT NULL THEN
        v_tipo_anterior := CASE WHEN v_litros_anterior = 0 THEN 'Vaciamiento' ELSE 'Desconexion' END;
        PERFORM fn_stock_ctx_set(v_tipo_anterior, p_id_empleado, p_id_canilla, NULL, NULL, p_motivo);

        UPDATE barril b
        SET estado = CASE WHEN b.litros_restantes = 0 THEN 'Vacío' ELSE 'Retirado' END,
            fecha_desconexion = v_fecha
        WHERE b.id_barril = v_id_barril_anterior
          AND b.estado = 'Conectado'
          AND b.id_canilla = p_id_canilla;

        GET DIAGNOSTICS v_filas = ROW_COUNT;
        IF v_filas <> 1 THEN
            RAISE EXCEPTION 'No se pudo desconectar el barril anterior.' USING ERRCODE = 'OM128';
        END IF;
    END IF;

    -- Conectar el nuevo; el trigger registra el movimiento 'Conexion'.
    PERFORM fn_stock_ctx_set('Conexion', p_id_empleado, p_id_canilla, NULL, NULL, p_motivo);

    UPDATE barril b
    SET id_canilla = p_id_canilla,
        id_empleado_conexion = p_id_empleado,
        fecha_conexion = v_fecha,
        fecha_desconexion = NULL,
        estado = 'Conectado'
    WHERE b.id_barril = p_id_barril_nuevo
      AND b.estado = 'En depósito'
      AND b.litros_restantes > 0;

    GET DIAGNOSTICS v_filas = ROW_COUNT;
    IF v_filas <> 1 THEN
        RAISE EXCEPTION 'No se pudo conectar el nuevo barril.' USING ERRCODE = 'OM129';
    END IF;

    PERFORM fn_stock_ctx_set(NULL, NULL, NULL, NULL, NULL, NULL);

    UPDATE canilla c
    SET estado = 'Activa'
    WHERE c.id_canilla = p_id_canilla
      AND c.estado = 'Sin Stock';

    RETURN QUERY
    SELECT
        p_id_canilla,
        v_id_barril_anterior,
        p_id_barril_nuevo,
        ce.nombre,
        b.litros_restantes,
        b.estado,
        ca.estado,
        'Cambio de barril realizado y auditado'::text
    FROM barril b
    JOIN cerveza ce ON ce.id_cerveza = b.id_cerveza
    JOIN canilla ca ON ca.id_canilla = b.id_canilla
    WHERE b.id_barril = p_id_barril_nuevo;
END;
$$;
