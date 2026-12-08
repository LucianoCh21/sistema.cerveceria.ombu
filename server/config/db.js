const path = require('path');
const { Pool, types } = require('pg');

// Cargar .env tanto si se ejecuta desde raíz como desde /server
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();

// ---------------------------------------------------------------------
// Tipos: se mantienen los mismos valores que devolvía mssql, así el JSON
// de la API (y el front) no cambia.
// - NUMERIC (saldo, litros, precios, abv): pg lo devuelve como texto; mssql
//   lo devolvía como número. Todos los numeric del esquema tienen a lo sumo
//   10 dígitos, así que entran en un Number sin perder precisión.
// - BIGINT (id_despacho, id_evento): queda como texto, igual que con mssql.
// - DATE (canilla.fecha_alta): medianoche UTC, igual que mssql. El parser por
//   defecto de pg usa la hora local y el JSON se correría 3 horas.
// ---------------------------------------------------------------------
const OID_NUMERIC = 1700;
const OID_DATE = 1082;
types.setTypeParser(OID_NUMERIC, (valor) => (valor === null ? null : Number(valor)));
types.setTypeParser(OID_DATE, (valor) => (valor === null ? null : new Date(`${valor}T00:00:00Z`)));

// DATABASE_URL: postgresql://usuario:contraseña@host:puerto/base
// DATABASE_SSL=true: conexión cifrada (Supabase). En local, sin SSL.
const ssl = process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false;

const dbConfig = {
    connectionString: process.env.DATABASE_URL,
    ssl,
    max: parseInt(process.env.DATABASE_POOL_MAX, 10) || 10,
    idleTimeoutMillis: 30000,
    // Si la base no responde, el pedido falla a los 5 s en vez de quedar colgado.
    connectionTimeoutMillis: 5000,
    // No retener el proceso (tests, scripts) solo por conexiones ociosas.
    allowExitOnIdle: true
};

if (!dbConfig.connectionString) {
    console.warn('[db] DATABASE_URL no está definida: se usan las variables PG* o los valores por defecto de pg.');
}

const pool = new Pool(dbConfig);

// Un cliente ocioso puede perder la conexión (reinicio de la base, red).
// Sin este handler el proceso terminaría por un 'error' no atrapado.
pool.on('error', (error) => {
    console.error('[db] Error en una conexión ociosa de PostgreSQL:', error.message);
});

/** Ejecuta una consulta suelta con parámetros $1, $2, ... */
const query = (texto, parametros) => pool.query(texto, parametros);

/**
 * Ejecuta fn(client) dentro de una transacción: BEGIN, COMMIT si fn termina bien
 * y ROLLBACK si lanza un error (que se vuelve a lanzar). La conexión siempre se
 * devuelve al pool. nivelAislamiento: 'READ COMMITTED' (por defecto), 'SERIALIZABLE', etc.
 */
const withTransaction = async (fn, nivelAislamiento) => {
    const client = await pool.connect();
    try {
        await client.query(nivelAislamiento ? `BEGIN ISOLATION LEVEL ${nivelAislamiento}` : 'BEGIN');
        const resultado = await fn(client);
        await client.query('COMMIT');
        return resultado;
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            console.error('[db] Error haciendo ROLLBACK:', rollbackError.message);
        }
        throw error;
    } finally {
        client.release();
    }
};

/** Verificación de vida para /api/health. */
const ping = async () => {
    await pool.query('SELECT 1');
};

module.exports = { pool, query, withTransaction, ping, dbConfig };
