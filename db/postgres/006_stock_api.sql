-- =====================================================================
-- 006_stock_api.sql · Módulo de stock para la API (etapa 4)
-- ---------------------------------------------------------------------
-- Ajustes al módulo de 002_stock.sql para operarlo desde la API:
--
--   1. movimientostockbarril.id_usuario: además del empleado, queda el
--      usuario del sistema que hizo la operación. La API lo informa con
--      set_config('ombu.stock_usuario', id, true) dentro de la transacción
--      y los dos triggers de auditoría lo copian al movimiento.
--   2. sp_cambiar_barril_canilla (cambia la función de Luciano):
--      - el barril que se saca, si le quedan litros, vuelve a En depósito
--        (antes quedaba Retirado y no se podía volver a conectar nunca);
--        si quedó en cero pasa a Vacío. Retirado queda solo para la baja
--        explícita (sp_retirar_barril);
--      - acepta como barril nuevo uno con recepción registrada O con saldo
--        inicial (los barriles de la semilla, anteriores al módulo).
--   3. Funciones nuevas: sp_conectar_barril (canilla libre),
--      sp_desconectar_barril y sp_retirar_barril.
--
-- Al volver a En depósito se limpian los datos de conexión del barril
-- (lo exige ck_barril_estado_conexion). La historia de cada conexión y
-- desconexión, con canilla, empleado, usuario y fecha, queda en
-- movimientostockbarril.
--
-- Todas las funciones fijan search_path = public, pg_temp (como 005).
-- Re-ejecutable: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE y permisos.
-- No borra datos.
-- =====================================================================

SET client_min_messages = warning;

-- =====================================================================
-- 1. Usuario en el movimiento de stock
-- =====================================================================

ALTER TABLE movimientostockbarril ADD COLUMN IF NOT EXISTS id_usuario integer NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_movimientostockbarril_usuario') THEN
        ALTER TABLE movimientostockbarril
            ADD CONSTRAINT fk_movimientostockbarril_usuario
            FOREIGN KEY (id_usuario) REFERENCES usuario (id_usuario);
    END IF;
END $$;

-- Historial ordenado por fecha (GET /api/stock/movimientos sin filtro de barril ni cerveza).
CREATE INDEX IF NOT EXISTS ix_movimientostockbarril_fecha
    ON movimientostockbarril (fecha_hora DESC, id_movimiento DESC);

-- =====================================================================
-- 2. Triggers de auditoría: copian ombu.stock_usuario
-- =====================================================================

CREATE OR REPLACE FUNCTION fn_trg_barril_auditar_stock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tipo         varchar(20)  := fn_stock_ctx('tipo');
    v_id_empleado  integer      := fn_stock_ctx('empleado')::integer;
    v_id_canilla   integer      := fn_stock_ctx('canilla')::integer;
    v_id_despacho  bigint       := fn_stock_ctx('despacho')::bigint;
    v_id_recepcion integer      := fn_stock_ctx('recepcion')::integer;
    v_motivo       varchar(250) := fn_stock_ctx('motivo');
    v_id_usuario   integer      := fn_stock_ctx('usuario')::integer;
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
            fecha_hora, motivo, estado_anterior, estado_nuevo, id_usuario
        )
        VALUES (
            NEW.id_barril,
            NEW.id_cerveza,
            COALESCE(
                v_tipo,
                CASE
                    WHEN OLD.litros_restantes <> NEW.litros_restantes THEN 'Ajuste'
                    WHEN OLD.estado <> NEW.estado AND NEW.estado = 'Conectado' THEN 'Conexion'
                    WHEN OLD.estado = 'Conectado' AND NEW.estado IN ('Vacío', 'Retirado', 'Agotado', 'En depósito')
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
            NEW.estado,
            v_id_usuario
        );
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION fn_trg_detallerecepcionbarril_registrar_movimiento()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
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
        fecha_hora, motivo, estado_anterior, estado_nuevo, id_usuario
    )
    VALUES (
        b.id_barril, b.id_cerveza, 'Recepcion',
        0.00, NEW.litros_recibidos, NEW.litros_recibidos,
        NULL, r.id_empleado, r.id_recepcion, NULL,
        r.fecha_recepcion,
        'Recepción de barril. Remito ' || r.numero_remito || '.',
        NULL, b.estado,
        fn_stock_ctx('usuario')::integer
    );

    RETURN NULL;
END;
$$;

-- =====================================================================
-- 3. Cambiar el barril de una canilla (reemplaza la versión de 002)
-- =====================================================================
-- Mismo orden de bloqueo que antes: canilla, barril anterior, barril nuevo.
-- El despacho bloquea el barril conectado (FOR UPDATE): un cambio y un
-- despacho sobre la misma canilla se ejecutan uno detrás del otro.
-- La canilla se bloquea con FOR NO KEY UPDATE (ver el comentario abajo).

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
SET search_path = public, pg_temp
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
    -- FOR NO KEY UPDATE (y no FOR UPDATE): dos cambios sobre la misma canilla
    -- igual se ponen en fila, pero no bloquea las FK que apuntan a la canilla.
    -- Con FOR UPDATE, un despacho en curso (que ya tiene el barril y al insertar
    -- en despacho pide KEY SHARE sobre la canilla) quedaba en deadlock con el cambio.
    SELECT c.estado INTO v_estado_canilla
    FROM canilla c
    WHERE c.id_canilla = p_id_canilla
    FOR NO KEY UPDATE;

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

    -- Recepción registrada o saldo inicial (barriles anteriores al módulo de stock).
    IF NOT EXISTS (SELECT 1 FROM detallerecepcionbarril d WHERE d.id_barril = p_id_barril_nuevo)
       AND NOT EXISTS (
           SELECT 1 FROM movimientostockbarril m
           WHERE m.id_barril = p_id_barril_nuevo AND m.tipo_movimiento = 'SaldoInicial'
       )
    THEN
        RAISE EXCEPTION 'El barril nuevo no tiene una recepción registrada.' USING ERRCODE = 'OM127';
    END IF;

    -- Desconectar el anterior: con litros vuelve a En depósito (sin datos de
    -- conexión, así se puede volver a conectar); en cero queda Vacío.
    IF v_id_barril_anterior IS NOT NULL THEN
        v_tipo_anterior := CASE WHEN v_litros_anterior = 0 THEN 'Vaciamiento' ELSE 'Desconexion' END;
        PERFORM fn_stock_ctx_set(v_tipo_anterior, p_id_empleado, p_id_canilla, NULL, NULL, p_motivo);

        UPDATE barril b
        SET estado               = CASE WHEN b.litros_restantes = 0 THEN 'Vacío' ELSE 'En depósito' END,
            id_canilla           = CASE WHEN b.litros_restantes = 0 THEN b.id_canilla END,
            id_empleado_conexion = CASE WHEN b.litros_restantes = 0 THEN b.id_empleado_conexion END,
            fecha_conexion       = CASE WHEN b.litros_restantes = 0 THEN b.fecha_conexion END,
            fecha_desconexion    = CASE WHEN b.litros_restantes = 0 THEN v_fecha END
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

-- =====================================================================
-- 4. Conectar un barril en una canilla libre
-- =====================================================================
-- Igual que el cambio, pero falla si la canilla ya tiene un barril
-- (no reemplaza en silencio). Bloquea la canilla antes de mirar.

CREATE OR REPLACE FUNCTION sp_conectar_barril(
    p_id_canilla   integer,
    p_id_barril    integer,
    p_id_empleado  integer,
    p_motivo       varchar(250) DEFAULT 'Conexión de barril'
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
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM 1 FROM canilla c WHERE c.id_canilla = p_id_canilla FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La canilla indicada no existe.' USING ERRCODE = 'OM120';
    END IF;

    IF EXISTS (
        SELECT 1 FROM barril b
        WHERE b.id_canilla = p_id_canilla
          AND b.estado = 'Conectado'
          AND b.fecha_desconexion IS NULL
    ) THEN
        RAISE EXCEPTION 'La canilla ya tiene un barril conectado. Use el cambio de barril.' USING ERRCODE = 'OM130';
    END IF;

    RETURN QUERY
    SELECT * FROM sp_cambiar_barril_canilla(p_id_canilla, p_id_barril, p_id_empleado, p_motivo);
END;
$$;

-- =====================================================================
-- 5. Desconectar un barril (sin conectar otro)
-- =====================================================================
-- Con litros vuelve a En depósito; en cero queda Vacío. La canilla queda
-- Sin Stock (no tiene barril para servir). Orden de bloqueo: canilla y
-- después barril, como sp_cambiar_barril_canilla.

CREATE OR REPLACE FUNCTION sp_desconectar_barril(
    p_id_barril    integer,
    p_id_empleado  integer,
    p_motivo       varchar(250)
)
RETURNS TABLE (
    id_barril        integer,
    id_canilla       integer,
    litros_restantes numeric(6,2),
    estado_anterior  varchar(20),
    estado_nuevo     varchar(20),
    resultado        text
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_id_canilla  integer;
    v_barril      barril%ROWTYPE;
    v_estado      varchar(20);
    v_fecha       timestamptz := clock_timestamp();
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM empleado e
        WHERE e.id_empleado = p_id_empleado
          AND e.rol IN ('Encargado', 'Reposición')
    ) THEN
        RAISE EXCEPTION 'El empleado no existe o no está habilitado para operar stock.' USING ERRCODE = 'OM131';
    END IF;

    IF p_motivo IS NULL OR length(btrim(p_motivo)) = 0 THEN
        RAISE EXCEPTION 'Debe indicar el motivo.' USING ERRCODE = 'OM132';
    END IF;

    SELECT b.id_canilla INTO v_id_canilla FROM barril b WHERE b.id_barril = p_id_barril;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'El barril indicado no existe.' USING ERRCODE = 'OM133';
    END IF;

    IF v_id_canilla IS NOT NULL THEN
        PERFORM 1 FROM canilla c WHERE c.id_canilla = v_id_canilla FOR NO KEY UPDATE;
    END IF;

    SELECT * INTO v_barril FROM barril b WHERE b.id_barril = p_id_barril FOR UPDATE;

    IF v_barril.estado <> 'Conectado' OR v_barril.id_canilla IS DISTINCT FROM v_id_canilla THEN
        RAISE EXCEPTION 'El barril no está conectado a una canilla.' USING ERRCODE = 'OM134';
    END IF;

    v_estado := CASE WHEN v_barril.litros_restantes = 0 THEN 'Vacío' ELSE 'En depósito' END;

    PERFORM fn_stock_ctx_set(
        CASE WHEN v_barril.litros_restantes = 0 THEN 'Vaciamiento' ELSE 'Desconexion' END,
        p_id_empleado, v_id_canilla, NULL, NULL, p_motivo);

    UPDATE barril b
    SET estado               = v_estado,
        id_canilla           = CASE WHEN v_estado = 'Vacío' THEN b.id_canilla END,
        id_empleado_conexion = CASE WHEN v_estado = 'Vacío' THEN b.id_empleado_conexion END,
        fecha_conexion       = CASE WHEN v_estado = 'Vacío' THEN b.fecha_conexion END,
        fecha_desconexion    = CASE WHEN v_estado = 'Vacío' THEN v_fecha END
    WHERE b.id_barril = p_id_barril;

    PERFORM fn_stock_ctx_set(NULL, NULL, NULL, NULL, NULL, NULL);

    UPDATE canilla c
    SET estado = 'Sin Stock'
    WHERE c.id_canilla = v_id_canilla
      AND c.estado = 'Activa';

    RETURN QUERY SELECT
        p_id_barril,
        v_id_canilla,
        v_barril.litros_restantes,
        v_barril.estado,
        v_estado,
        'Barril desconectado y auditado'::text;
END;
$$;

-- =====================================================================
-- 6. Retirar un barril (baja lógica)
-- =====================================================================
-- Mismo criterio que el cambio de barril de Luciano: Retirado si le
-- quedan litros, Vacío si no. Solo barriles en depósito: uno conectado
-- primero se desconecta o se cambia. Reusa sp_ajustar_litros_barril
-- (que valida el empleado y el motivo y registra el movimiento).

CREATE OR REPLACE FUNCTION sp_retirar_barril(
    p_id_barril    integer,
    p_id_empleado  integer,
    p_motivo       varchar(250)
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
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_barril  barril%ROWTYPE;
BEGIN
    SELECT * INTO v_barril FROM barril b WHERE b.id_barril = p_id_barril FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'El barril indicado no existe.' USING ERRCODE = 'OM133';
    END IF;

    IF v_barril.estado = 'Conectado' THEN
        RAISE EXCEPTION 'El barril está conectado: desconéctelo o cámbielo antes de retirarlo.' USING ERRCODE = 'OM135';
    END IF;

    IF v_barril.estado <> 'En depósito' THEN
        RAISE EXCEPTION 'Solo se puede retirar un barril En depósito.' USING ERRCODE = 'OM136';
    END IF;

    RETURN QUERY
    SELECT * FROM sp_ajustar_litros_barril(
        p_id_barril,
        v_barril.litros_restantes,
        p_id_empleado,
        p_motivo,
        (CASE WHEN v_barril.litros_restantes > 0 THEN 'Retirado' ELSE 'Vacío' END)::varchar
    );
END;
$$;

-- =====================================================================
-- 7. search_path de las funciones de 002 que no se reemplazan acá
-- =====================================================================
ALTER FUNCTION public.sp_ajustar_litros_barril(integer, numeric, integer, varchar, varchar)
    SET search_path = public, pg_temp;

-- =====================================================================
-- 8. Permisos: solo el backend (ombu_app) ejecuta las funciones
-- ---------------------------------------------------------------------
-- PostgreSQL da EXECUTE a PUBLIC en cada función nueva. Se quita a
-- public, anon y authenticated (la API pública de Supabase) y se da a
-- ombu_app. En local, anon/authenticated/ombu_app pueden no existir
-- todavía (los crea 090_rls.sql): en ese caso se saltean sin fallar.
-- En Supabase, correr 090_rls.sql de nuevo después de esta migración.
-- =====================================================================
DO $$
DECLARE
    f   text;
    rol text;
    funciones text[] := ARRAY[
        'public.fn_trg_barril_auditar_stock()',
        'public.fn_trg_detallerecepcionbarril_registrar_movimiento()',
        'public.sp_cambiar_barril_canilla(integer, integer, integer, varchar)',
        'public.sp_conectar_barril(integer, integer, integer, varchar)',
        'public.sp_desconectar_barril(integer, integer, varchar)',
        'public.sp_retirar_barril(integer, integer, varchar)'
    ];
BEGIN
    FOREACH f IN ARRAY funciones LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
        FOREACH rol IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
                EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM %I', f, rol);
            END IF;
        END LOOP;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ombu_app') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ombu_app', f);
        END IF;
    END LOOP;
END $$;
