-- =====================================================================
-- 005_search_path.sql · search_path fijo en las funciones
-- ---------------------------------------------------------------------
-- Supabase (Security Advisor) marca "Function Search Path Mutable" en
-- cada función que no fija su search_path: quien la llama podría poner
-- antes otro esquema y hacer que la función use tablas o funciones
-- ajenas. Se fija a public (donde están las tablas) y pg_temp al final.
--
-- 001 y 003 no tienen funciones; todas son de 002_stock.sql.
-- Re-ejecutable: ALTER FUNCTION ... SET pisa el valor anterior.
-- Si se agrega una función nueva, sumarla acá.
-- =====================================================================

-- Contexto de stock (reemplazo de SESSION_CONTEXT)
ALTER FUNCTION public.fn_stock_ctx(text)
    SET search_path = public, pg_temp;

ALTER FUNCTION public.fn_stock_ctx_set(text, integer, integer, bigint, integer, text)
    SET search_path = public, pg_temp;

-- Funciones de los triggers de auditoría
ALTER FUNCTION public.fn_trg_barril_auditar_stock()
    SET search_path = public, pg_temp;

ALTER FUNCTION public.fn_trg_detallerecepcionbarril_registrar_movimiento()
    SET search_path = public, pg_temp;

-- Operaciones de stock
ALTER FUNCTION public.sp_ajustar_litros_barril(integer, numeric, integer, varchar, varchar)
    SET search_path = public, pg_temp;

ALTER FUNCTION public.sp_cambiar_barril_canilla(integer, integer, integer, varchar)
    SET search_path = public, pg_temp;
