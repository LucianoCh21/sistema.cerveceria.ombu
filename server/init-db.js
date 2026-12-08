#!/usr/bin/env node
/**
 * Inicialización de la base PostgreSQL de Cervecería Ombú.
 *
 * Corre en orden las migraciones de db/postgres/ (001 → 006 → 090) contra DATABASE_URL.
 * NO es destructivo: los scripts son re-ejecutables (CREATE ... IF NOT EXISTS,
 * ON CONFLICT DO NOTHING), no borran tablas ni datos y se pueden correr sobre una
 * base que ya tiene datos.
 *
 * Uso: node init-db.js   (o: npm run init-db)
 * El flag --force de la versión de SQL Server ya no hace falta; se acepta y se ignora
 * para no romper scripts que todavía lo pasan (deploy/levantar.sh).
 */
const { pool, dbConfig } = require('./config/db');
const { aplicarMigraciones, encontrarCarpeta } = require('./db/migraciones');

const describirDestino = () => {
    try {
        const url = new URL(dbConfig.connectionString);
        return `${url.hostname}:${url.port || 5432}${url.pathname}`; // sin usuario ni contraseña
    } catch (_) {
        return '(variables PG* / valores por defecto)';
    }
};

async function initDatabase() {
    console.log('========================================================');
    console.log('🍺 Migraciones PostgreSQL - Cervecería Ombú');
    console.log('========================================================');

    const dir = encontrarCarpeta();
    if (!dir) {
        console.error('❌ No se encontró db/postgres/ (en Docker se monta en /db/postgres).');
        process.exit(1);
    }
    console.log(`📄 Migraciones: ${dir}`);
    console.log(`🔌 Base: ${describirDestino()} (SSL: ${dbConfig.ssl ? 'sí' : 'no'})`);

    const client = await pool.connect();
    try {
        const archivos = await aplicarMigraciones(client, { dir, log: (linea) => console.log(`   ${linea}`) });
        console.log(`\n🎉 ${archivos.length} migraciones aplicadas.`);

        console.log('\n📊 Filas por tabla:');
        const tablas = ['canilla', 'barril', 'cerveza', 'tarjetanfc', 'despacho', 'recarga', 'movimientostockbarril', 'rol', 'permiso'];
        for (const tabla of tablas) {
            const res = await client.query(`SELECT count(*)::int AS total FROM ${tabla}`);
            console.log(`   - ${tabla.padEnd(22)}: ${res.rows[0].total}`);
        }
        console.log('\n✅ Base lista.');
    } catch (err) {
        console.error('\n❌ Error aplicando migraciones:', err.message);
        process.exitCode = 1;
    } finally {
        client.release();
        await pool.end();
    }
}

initDatabase();
