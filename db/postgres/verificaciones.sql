-- =====================================================================
-- verificaciones.sql · Pruebas de las migraciones (PostgreSQL / Supabase)
-- ---------------------------------------------------------------------
-- Correr después de 001 → 004 y 090, como dueño de las tablas:
--   psql -X -v ON_ERROR_STOP=1 -f db/postgres/verificaciones.sql
--
-- NO modifica datos: lo que escribe (7.4 y la demo de la sección 8) va
-- dentro de BEGIN ... ROLLBACK. Se puede correr las veces que haga falta.
-- Las secciones siguen la guía del módulo de stock (Guia_OmbuDB_stock,
-- secciones 7 y 8) y la guía de Supabase/RLS (sección 4).
-- La prueba de concurrencia necesita DOS sesiones: está al final, comentada.
-- =====================================================================

\pset null '(null)'
\pset footer on

\echo '=== 0. Conteo de filas por tabla ==='
SELECT relname AS tabla,
       (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I', relname), false, true, '')))[1]::text::int AS filas
FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
ORDER BY relname;

-- ---------------------------------------------------------------------
\echo '=== 7.1. Resumen general de stock (vw_stock_cervezas) ==='
SELECT *
FROM vw_stock_cervezas
ORDER BY CASE alerta_stock WHEN 'SIN STOCK' THEN 1 WHEN 'STOCK BAJO' THEN 2 ELSE 3 END,
         cerveza;

-- ---------------------------------------------------------------------
\echo '=== 7.2. Barriles conectados por canilla ==='
SELECT ca.numero AS numero_canilla, b.id_barril, c.nombre AS cerveza,
       b.litros_totales, b.litros_restantes, b.estado, b.fecha_conexion
FROM barril b
JOIN canilla ca ON ca.id_canilla = b.id_canilla
JOIN cerveza c  ON c.id_cerveza = b.id_cerveza
WHERE b.estado = 'Conectado'
  AND b.fecha_desconexion IS NULL
ORDER BY ca.numero;

-- ---------------------------------------------------------------------
\echo '=== 7.3. Barriles en depósito que pueden conectarse ==='
SELECT b.id_barril, c.nombre AS cerveza, b.litros_totales, b.litros_restantes,
       r.numero_remito, r.fecha_recepcion
FROM barril b
JOIN cerveza c ON c.id_cerveza = b.id_cerveza
JOIN detallerecepcionbarril d ON d.id_barril = b.id_barril
JOIN recepcionbarriles r ON r.id_recepcion = d.id_recepcion
WHERE b.estado = 'En depósito'
  AND b.litros_restantes > 0
ORDER BY c.nombre, b.id_barril;

-- ---------------------------------------------------------------------
\echo '=== 7.4. Registrar una recepción nueva (se revierte al final) ==='
BEGIN;

DO $$
DECLARE
    v_id_cerveza   integer := 1;           -- Caravana IPA
    v_litros       numeric(6,2) := 50.00;
    v_id_proveedor integer;
    v_id_empleado  integer;
    v_id_recepcion integer;
    v_id_barril    integer;
    v_remito       varchar(40);
BEGIN
    SELECT id_proveedor INTO v_id_proveedor FROM cerveza WHERE id_cerveza = v_id_cerveza;

    SELECT id_empleado INTO v_id_empleado
    FROM empleado
    WHERE rol IN ('Encargado', 'Reposición')
    ORDER BY CASE WHEN rol = 'Encargado' THEN 0 ELSE 1 END, id_empleado
    LIMIT 1;

    v_remito := 'DEMO-' || left(replace(gen_random_uuid()::text, '-', ''), 30);

    IF v_id_proveedor IS NULL OR v_id_empleado IS NULL THEN
        RAISE EXCEPTION 'No se encontró proveedor o empleado para registrar la recepción.' USING ERRCODE = 'OM160';
    END IF;

    INSERT INTO recepcionbarriles (id_proveedor, id_empleado, fecha_recepcion, numero_remito, observaciones)
    VALUES (v_id_proveedor, v_id_empleado, now(), v_remito, 'Recepción de prueba de Caravana IPA.')
    RETURNING id_recepcion INTO v_id_recepcion;

    INSERT INTO barril (id_cerveza, id_canilla, id_empleado_conexion, litros_totales, litros_restantes,
                        fecha_conexion, fecha_desconexion, estado)
    VALUES (v_id_cerveza, NULL, NULL, v_litros, v_litros, NULL, NULL, 'En depósito')
    RETURNING id_barril INTO v_id_barril;

    -- El trigger del detalle registra el movimiento 'Recepcion'.
    INSERT INTO detallerecepcionbarril (id_recepcion, id_barril, litros_recibidos, lote_proveedor)
    VALUES (v_id_recepcion, v_id_barril, v_litros, 'LOTE-DEMO');

    RAISE NOTICE 'Recepción % registrada: barril % en depósito, remito %', v_id_recepcion, v_id_barril, v_remito;
END $$;

\echo '--- Movimiento generado por el trigger (debe ser una fila Recepcion de +50):'
SELECT m.tipo_movimiento, m.id_barril, m.litros_antes, m.litros_despues, m.delta_litros,
       m.id_recepcion, m.estado_nuevo, m.motivo
FROM movimientostockbarril m
WHERE m.id_barril = (SELECT max(id_barril) FROM barril);

\echo '--- Una recepción inválida (barril ya conectado) debe fallar con SQLSTATE OM101:'
DO $$
BEGIN
    INSERT INTO detallerecepcionbarril (id_recepcion, id_barril, litros_recibidos)
    VALUES ((SELECT max(id_recepcion) FROM recepcionbarriles), 2, 50.00);
    RAISE EXCEPTION 'ERROR DE PRUEBA: la recepción inválida no falló';
EXCEPTION WHEN SQLSTATE 'OM101' THEN
    RAISE NOTICE 'OK: rechazada con OM101 (%).', SQLERRM;
END $$;

ROLLBACK;

-- ---------------------------------------------------------------------
\echo '=== 7.5. Historial de movimientos (últimos 100) ==='
SELECT m.fecha_hora, m.tipo_movimiento, m.id_barril, c.nombre AS cerveza,
       m.litros_antes, m.litros_despues, m.delta_litros, m.id_canilla,
       m.id_empleado, m.id_despacho, m.estado_anterior, m.estado_nuevo, m.motivo
FROM movimientostockbarril m
JOIN cerveza c ON c.id_cerveza = m.id_cerveza
ORDER BY m.fecha_hora DESC, m.id_movimiento DESC
LIMIT 100;

-- ---------------------------------------------------------------------
\echo '=== 7.6. Dos barriles en la misma canilla (debe dar 0 filas) ==='
SELECT id_canilla, count(*) AS cantidad_conectada
FROM barril
WHERE estado = 'Conectado'
  AND fecha_desconexion IS NULL
GROUP BY id_canilla
HAVING count(*) > 1;

-- ---------------------------------------------------------------------
\echo '=== 7.7. Litros fuera de rango (debe dar 0 filas) ==='
SELECT id_barril, litros_totales, litros_restantes, estado
FROM barril
WHERE litros_totales <= 0
   OR litros_restantes < 0
   OR litros_restantes > litros_totales;

-- Controles extra del script original (sección 4.9, puntos 8 y 9).
\echo '=== 7.8. Detalle de recepción sin movimiento Recepcion (debe dar 0 filas) ==='
SELECT d.id_detalle, d.id_barril
FROM detallerecepcionbarril d
WHERE NOT EXISTS (
    SELECT 1 FROM movimientostockbarril m
    WHERE m.id_barril = d.id_barril AND m.tipo_movimiento = 'Recepcion'
);

\echo '=== 7.9. Movimientos cuyo delta no cierra (debe dar 0 filas) ==='
SELECT id_movimiento, litros_antes, litros_despues, delta_litros
FROM movimientostockbarril
WHERE delta_litros <> litros_despues - litros_antes;

-- ---------------------------------------------------------------------
\echo '=== 8. Demo: cambiar el barril de la canilla 1 (se revierte al final) ==='
BEGIN;

\echo '--- Antes:'
SELECT b.id_barril, b.id_canilla, c.nombre AS cerveza, b.litros_restantes, b.estado
FROM barril b JOIN cerveza c ON c.id_cerveza = b.id_cerveza
WHERE b.id_canilla = 1 OR (c.nombre = 'Caravana IPA' AND b.estado = 'En depósito')
ORDER BY b.id_barril;

\echo '--- Cambio:'
SELECT *
FROM sp_cambiar_barril_canilla(
    1,
    (SELECT b.id_barril
     FROM barril b
     JOIN cerveza c ON c.id_cerveza = b.id_cerveza
     JOIN detallerecepcionbarril d ON d.id_barril = b.id_barril
     WHERE c.nombre = 'Caravana IPA' AND b.estado = 'En depósito' AND b.litros_restantes > 0
     ORDER BY b.id_barril DESC
     LIMIT 1),
    (SELECT id_empleado FROM empleado
     WHERE rol IN ('Encargado', 'Reposición')
     ORDER BY CASE WHEN rol = 'Encargado' THEN 0 ELSE 1 END, id_empleado
     LIMIT 1),
    'Demostración académica de cambio de barril en canilla 1.'
);

\echo '--- Después (desde 006: el anterior vuelve a En depósito con su remanente, sin datos de conexión; el nuevo, Conectado):'
SELECT b.id_barril, b.id_canilla, c.nombre AS cerveza, b.litros_restantes, b.estado,
       b.fecha_conexion, b.fecha_desconexion
FROM barril b JOIN cerveza c ON c.id_cerveza = b.id_cerveza
WHERE b.id_barril IN (
    SELECT id_barril FROM movimientostockbarril
    WHERE tipo_movimiento IN ('Desconexion', 'Vaciamiento', 'Conexion')
      AND motivo LIKE 'Demostración académica%')
ORDER BY b.id_barril;

\echo '--- Movimientos registrados por el trigger (Desconexion y Conexion, con empleado y canilla):'
SELECT tipo_movimiento, id_barril, litros_antes, litros_despues, id_canilla, id_empleado,
       estado_anterior, estado_nuevo, motivo
FROM movimientostockbarril
WHERE motivo LIKE 'Demostración académica%'
ORDER BY id_movimiento;

\echo '--- El contexto ombu.stock_* quedó limpio después de la función (debe dar (null)):'
SELECT fn_stock_ctx('tipo') AS stock_tipo, fn_stock_ctx('motivo') AS stock_motivo;

\echo '--- Errores de negocio con SQLSTATE propio:'
DO $$
BEGIN
    BEGIN
        PERFORM sp_cambiar_barril_canilla(999, 8, 1, 'x');
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM120' THEN
        RAISE NOTICE 'OK OM120: %', SQLERRM;
    END;
    BEGIN
        PERFORM sp_cambiar_barril_canilla(2, 10, 1, 'x');   -- barril 10 = Honey, Vacío
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM126' THEN
        RAISE NOTICE 'OK OM126: %', SQLERRM;
    END;
    BEGIN
        PERFORM sp_cambiar_barril_canilla(2, 11, 2, 'x');   -- empleado 2 = Cajero
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM122' THEN
        RAISE NOTICE 'OK OM122: %', SQLERRM;
    END;
    BEGIN
        PERFORM sp_ajustar_litros_barril(2, 10.00, 1, 'x');  -- barril 2 está Conectado
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM113' THEN
        RAISE NOTICE 'OK OM113: %', SQLERRM;
    END;
    -- 006_stock_api.sql
    BEGIN
        PERFORM sp_conectar_barril(2, 11, 1, 'x');          -- canilla 2 ocupada
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM130' THEN
        RAISE NOTICE 'OK OM130: %', SQLERRM;
    END;
    BEGIN
        PERFORM sp_desconectar_barril(11, 1, 'x');          -- barril 11 está En depósito
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM134' THEN
        RAISE NOTICE 'OK OM134: %', SQLERRM;
    END;
    BEGIN
        PERFORM sp_retirar_barril(2, 1, 'x');               -- barril 2 está Conectado
        RAISE EXCEPTION 'ERROR DE PRUEBA: no falló';
    EXCEPTION WHEN SQLSTATE 'OM135' THEN
        RAISE NOTICE 'OK OM135: %', SQLERRM;
    END;
END $$;

\echo '--- 006: un barril de la semilla se desconecta (vuelve a En depósito) y se vuelve a conectar:'
SELECT estado_anterior, estado_nuevo, litros_restantes FROM sp_desconectar_barril(3, 1, 'Demostración 006: desconectar.');
SELECT estado_barril, estado_canilla FROM sp_conectar_barril(3, 3, 1, 'Demostración 006: reconectar.');

ROLLBACK;

-- ---------------------------------------------------------------------
\echo '=== 9. RLS (guía de Supabase, sección 4) ==='
\echo '--- Todas las tablas con rls_activado = true:'
SELECT relname AS tabla, relrowsecurity AS rls_activado
FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
ORDER BY relname;

\echo '--- Políticas (una backend_ombu por tabla, para ombu_app):'
SELECT tablename, policyname, roles FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename;

\echo '--- Simular la API pública (anon): debe dar error de permiso en tabla, vista y función'
DO $$
DECLARE
    v_n integer;
BEGIN
    SET LOCAL ROLE anon;
    BEGIN
        SELECT count(*) INTO v_n FROM barril;
        RAISE NOTICE 'FALLA: anon pudo leer barril (% filas)', v_n;
    EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'OK anon -> barril: %', SQLERRM;
    END;
    BEGIN
        SELECT count(*) INTO v_n FROM vw_stock_cervezas;
        RAISE NOTICE 'FALLA: anon pudo leer vw_stock_cervezas (% filas)', v_n;
    EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'OK anon -> vw_stock_cervezas: %', SQLERRM;
    END;
    BEGIN
        PERFORM sp_ajustar_litros_barril(8, 1.00, 1, 'x');
        RAISE NOTICE 'FALLA: anon pudo ejecutar sp_ajustar_litros_barril';
    EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'OK anon -> sp_ajustar_litros_barril: %', SQLERRM;
    END;
    RESET ROLE;
END $$;

\echo '--- Simular el backend (ombu_app): debe ver filas'
BEGIN;
SET LOCAL ROLE ombu_app;
SELECT 'barril' AS objeto, count(*) AS filas FROM barril
UNION ALL SELECT 'despacho', count(*) FROM despacho
UNION ALL SELECT 'vw_stock_cervezas', count(*) FROM vw_stock_cervezas
UNION ALL SELECT 'rol_permiso', count(*) FROM rol_permiso;
ROLLBACK;

\echo '--- ombu_app puede operar stock (cambio de barril, se revierte):'
BEGIN;
SET LOCAL ROLE ombu_app;
SELECT id_canilla, id_barril_anterior, id_barril_nuevo, cerveza_conectada, estado_barril, resultado
FROM sp_cambiar_barril_canilla(1, 8, 1, 'Prueba de permisos de ombu_app.');
ROLLBACK;

-- ---------------------------------------------------------------------
-- 10. Concurrencia (requiere DOS sesiones; correr a mano o con un script).
--     Dos sesiones conectan barriles distintos a la MISMA canilla vacía.
--     El índice parcial uq_barril_canilla_conectado deja pasar a una sola.
--
--   Sesión A:
--     BEGIN;
--     UPDATE barril SET estado = 'Conectado', id_canilla = 8,
--            id_empleado_conexion = 1, fecha_conexion = now()
--     WHERE id_barril = 8;            -- Caravana IPA, en depósito
--     -- (no confirmar todavía)
--
--   Sesión B:
--     BEGIN;
--     UPDATE barril SET estado = 'Conectado', id_canilla = 8,
--            id_empleado_conexion = 1, fecha_conexion = now()
--     WHERE id_barril = 11;           -- Red Honey, en depósito
--     -- queda ESPERANDO: la fila de A todavía no está confirmada
--
--   Sesión A:  COMMIT;
--   Sesión B:  ERROR: duplicate key value violates unique constraint
--              "uq_barril_canilla_conectado" (SQLSTATE 23505)
--
--   Con la función sp_cambiar_barril_canilla, la segunda sesión no llega
--   al índice: espera el FOR UPDATE de la canilla y, cuando A confirma,
--   hace un cambio válido (desconecta el barril que conectó A).
-- ---------------------------------------------------------------------

\echo '=== Fin de las verificaciones ==='
