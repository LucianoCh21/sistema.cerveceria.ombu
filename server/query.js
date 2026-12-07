#!/usr/bin/env node
const readline = require('readline');
const { query, ping } = require('./config/db');

async function executeQuery(queryText) {
    if (!queryText.trim()) return;
    try {
        const start = Date.now();
        const resultados = await query(queryText);
        const duration = Date.now() - start;
        // Con varias sentencias separadas por ';' pg devuelve un resultado por sentencia: se muestra el último.
        const result = Array.isArray(resultados) ? resultados[resultados.length - 1] : resultados;

        if (result.command === 'SELECT' && result.rows.length > 0) {
            console.log(`\n📋 Resultado (${result.rows.length} fila${result.rows.length > 1 ? 's' : ''}, ${duration}ms):`);
            console.table(result.rows);
        } else if (result.command !== 'SELECT' && result.rowCount !== null) {
            console.log(`\n✅ Operación ejecutada con éxito (${result.command}). Filas afectadas: ${result.rowCount} (${duration}ms)`);
        } else {
            console.log(`\n⚠️ La consulta no retornó registros (${duration}ms).`);
        }
    } catch (error) {
        console.error(`\n❌ Error SQL: ${error.message}`);
    }
}

async function main() {
    const argQuery = process.argv.slice(2).join(' ');

    if (argQuery) {
        // Ejecución directa de una consulta por parámetro
        await executeQuery(argQuery);
        process.exit(0);
    }

    // Modo interactivo (consola interactiva para practicar SELECTs)
    console.log(`========================================================`);
    console.log(`🍺 Consola Interactiva SQL - Cervecería Ombú (OmbuDB)`);
    console.log(`Escribí tu consulta SQL (ej: SELECT * FROM canilla)`);
    console.log(`Para salir escribí 'exit' o presioná Ctrl+C`);
    console.log(`========================================================\n`);

    try {
        await ping();
        console.log(`✅ Conexión establecida con PostgreSQL (DATABASE_URL)\n`);
    } catch (err) {
        console.error(`❌ No se pudo conectar a PostgreSQL: ${err.message}`);
        console.error(`Revisá DATABASE_URL en el .env y que la base esté levantada (docker compose up -d postgres).\n`);
        process.exit(1);
    }

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: 'OmbuDB> '
    });

    rl.prompt();

    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'quit') {
            rl.close();
            return;
        }

        if (trimmed) {
            await executeQuery(trimmed);
        }
        console.log('');
        rl.prompt();
    });

    rl.on('close', () => {
        console.log('\n👋 ¡Hasta luego!');
        process.exit(0);
    });
}

main();
