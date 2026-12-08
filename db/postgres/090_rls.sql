-- =====================================================================
-- 090_rls.sql · Bloqueo con Row Level Security (Supabase / PostgreSQL)
-- ---------------------------------------------------------------------
-- Correr DESPUÉS de crear las tablas, y de nuevo cada vez que se agregue
-- una tabla. Re-ejecutable.
--
-- Preámbulo (agregado para PostgreSQL local): en un Postgres sin Supabase
-- no existen los roles anon/authenticated, y ombu_app todavía no se creó.
-- Se crean SIN login y solo si faltan. En Supabase, anon y authenticated
-- ya existen; ombu_app se crea antes, a mano, con LOGIN y contraseña
-- (paso 1 de la guía), así que el preámbulo no lo toca.
-- =====================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ombu_app') THEN
        CREATE ROLE ombu_app NOLOGIN;
    END IF;
END $$;

-- ---------------------------------------------------------------------
-- Desde acá: script de docs/GUIA_SUPABASE_RLS_Luciano.md, sección 4, sin cambios.
-- ---------------------------------------------------------------------

-- 1) Rol propio para el backend (correr UNA sola vez; cambiar la contraseña)
-- CREATE ROLE ombu_app LOGIN PASSWORD 'CAMBIAR_POR_UNA_LARGA';

-- 2) Permisos de uso para el backend
GRANT USAGE ON SCHEMA public TO ombu_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ombu_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ombu_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ombu_app;
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA public TO ombu_app;

-- 3) Quitarle todo a los roles de la API pública de Supabase
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated, public;
GRANT  EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ombu_app;

-- 4) RLS en cada tabla + una política que solo abre para ombu_app
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format('DROP POLICY IF EXISTS backend_ombu ON public.%I', t.tablename);
    EXECUTE format(
      'CREATE POLICY backend_ombu ON public.%I FOR ALL TO ombu_app USING (true) WITH CHECK (true)',
      t.tablename);
  END LOOP;
END $$;
