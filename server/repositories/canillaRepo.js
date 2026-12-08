const { query } = require('../config/db');

/**
 * Repositorio de Canillas (OmbuDB, PostgreSQL)
 */
class CanillaRepository {
    async findById(idCanilla) {
        const result = await query('SELECT id_canilla, estado FROM canilla WHERE id_canilla = $1', [idCanilla]);
        return result.rows[0] || null;
    }
}

module.exports = new CanillaRepository();
