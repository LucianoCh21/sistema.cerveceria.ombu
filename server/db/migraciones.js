const fs = require('fs');
const path = require('path');

// Carpeta de migraciones: en el repo está en db/postgres (al lado de server/);
// en el contenedor de la API se monta en /db/postgres (ver docker-compose.yml).
const CANDIDATAS = [
    process.env.MIGRACIONES_DIR,
    path.resolve(__dirname, '../../db/postgres'),
    '/db/postgres'
].filter(Boolean);

const encontrarCarpeta = () => CANDIDATAS.find((dir) => fs.existsSync(path.join(dir, '001_esquema.sql')));

/** Archivos NNN_nombre.sql en orden (001 → 006 → 090). verificaciones.sql queda afuera. */
const listarMigraciones = (dir) =>
    fs.readdirSync(dir)
        .filter((archivo) => /^\d{3}_[\w-]+\.sql$/.test(archivo))
        .sort();

/**
 * Corre las migraciones en orden con el cliente dado. Los scripts son re-ejecutables
 * (no borran nada ni duplican filas), así que se pueden correr sobre una base existente.
 * Frena ante el primer error.
 */
const aplicarMigraciones = async (client, { dir = encontrarCarpeta(), log = () => {} } = {}) => {
    if (!dir) throw new Error(`No se encontró la carpeta de migraciones (buscado en: ${CANDIDATAS.join(', ')})`);
    const archivos = listarMigraciones(dir);
    for (const archivo of archivos) {
        const sql = fs.readFileSync(path.join(dir, archivo), 'utf8');
        const inicio = Date.now();
        try {
            await client.query(sql);
        } catch (error) {
            error.message = `${archivo}: ${error.message}`;
            throw error;
        }
        log(`OK  ${archivo} (${Date.now() - inicio} ms)`);
    }
    return archivos;
};

module.exports = { aplicarMigraciones, listarMigraciones, encontrarCarpeta };
