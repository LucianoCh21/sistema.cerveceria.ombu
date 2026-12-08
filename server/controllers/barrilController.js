const { query, withTransaction } = require('../config/db');
const { getRedisClient } = require('../config/redis');

/**
 * Invalida la caché del resumen de stock (stockController, TTL 60 s) después de un commit,
 * para que el panel no muestre el estado anterior. Si Redis no responde, la caché
 * expira sola por TTL: el error se registra pero no hace fallar la operación ya confirmada.
 */
const invalidarCacheStock = async () => {
    try {
        await getRedisClient().del('stock:muro:resumen');
    } catch (error) {
        console.warn("No se pudo invalidar la caché de stock:", error.message);
    }
};

/**
 * Obtiene todos los barriles que no estén en estado 'Retirado'.
 * Útil para alimentar tu Dashboard y mostrar el stock actual de las canillas.
 */
const getBarriles = async (req, res) => {
    try {
        // ORDER BY explícito: SQL Server los devolvía por id (índice agrupado); PostgreSQL no garantiza orden.
        const result = await query("SELECT * FROM barril WHERE estado <> 'Retirado' ORDER BY id_barril");
        res.status(200).json(result.rows);
    } catch (error) {
        console.error("Error al obtener los barriles:", error);
        res.status(500).json({ error: "Error interno del servidor al obtener barriles." });
    }
};

/**
 * Aplica un Soft Delete (Baja lógica) a un barril.
 * No borra el registro físicamente para no perder el historial de consumos.
 * Actualiza su estado a 'Retirado', libera la canilla (id_canilla = NULL), 
 * y registra la fecha exacta de desconexión.
 */
const retirarBarril = async (req, res) => {
    const { id } = req.params;

    try {
        // 1. Verificamos si el barril existe en la base de datos
        const verifyResult = await query("SELECT id_barril, estado FROM barril WHERE id_barril = $1", [id]);

        if (verifyResult.rows.length === 0) {
            return res.status(404).json({ error: "Barril no encontrado." });
        }

        // Evitamos volver a retirar un barril que ya fue retirado
        if (verifyResult.rows[0].estado === 'Retirado') {
            return res.status(400).json({ error: "El barril ya se encuentra retirado." });
        }

        // 2. Ejecutamos el Soft Delete cambiando el estado.
        // Un barril que nunca se conectó ('En depósito', sin fecha_conexion) queda sin
        // fecha_desconexion: ck_barril_estado_conexion no admite una sin la otra.
        await query(`
            UPDATE barril
            SET estado = 'Retirado',
                id_canilla = NULL,
                fecha_desconexion = CASE WHEN fecha_conexion IS NULL THEN NULL ELSE now() END
            WHERE id_barril = $1
        `, [id]);

        await invalidarCacheStock();

        res.status(204).send(); // Status 204 significa "Operación exitosa, sin contenido extra para devolver"
    } catch (error) {
        console.error("Error al retirar el barril:", error);
        res.status(500).json({ error: "Error interno del servidor al retirar el barril." });
    }
};

/** Rechazo de negocio dentro de la transacción: provoca ROLLBACK y se responde con su status. */
class RechazoConexion extends Error {
    constructor(status, mensaje) {
        super(mensaje);
        this.status = status;
    }
}

// SQLSTATE de PostgreSQL para violación de UNIQUE (uq_barril_canilla_conectado).
const PG_UNIQUE_VIOLATION = '23505';

/**
 * Asigna un barril a una canilla física.
 * CRÍTICO (RN-03): transacción READ COMMITTED con SELECT ... FOR UPDATE sobre la canilla
 * y el barril. Dos empleados que conectan en la misma canilla quedan en fila: el segundo
 * espera al primero y después ve el barril ya conectado (409). El índice único parcial
 * uq_barril_canilla_conectado es la última barrera (23505 -> 409).
 */
const conectarBarril = async (req, res) => {
    // 1. Extraemos los parámetros. El empleado que conecta sale del usuario logueado
    // (usuario.id_empleado en el JWT), no del cuerpo: queda registrado quién operó.
    const { id_barril, id_canilla } = req.body || {};
    const id_empleado_conexion = req.usuario && req.usuario.id_empleado;

    if (!id_barril || !id_canilla) {
        return res.status(400).json({ error: "Se requiere id_barril e id_canilla." });
    }
    if (!id_empleado_conexion) {
        return res.status(409).json({
            error: "Tu usuario no está vinculado a un empleado: no puede operar barriles.",
            codigo: "USUARIO_SIN_EMPLEADO"
        });
    }

    try {
        await withTransaction(async (client) => {
            // 2. Bloqueamos la canilla: otra conexión a la misma canilla espera hasta el commit.
            await client.query('SELECT id_canilla FROM canilla WHERE id_canilla = $1 FOR UPDATE', [id_canilla]);

            // 3. ¿La canilla ya tiene un barril conectado?
            const canillaCheck = await client.query(`
                SELECT id_barril
                FROM barril
                WHERE id_canilla = $1 AND estado = 'Conectado'
            `, [id_canilla]);

            if (canillaCheck.rows.length > 0) {
                throw new RechazoConexion(409, "La canilla ya tiene un barril conectado.");
            }

            // 3b. Validamos el estado del barril (bloqueado en la misma transacción): un barril
            // conectado en otra canilla no se mueve en silencio y uno agotado no se reconecta.
            const barrilCheck = await client.query(`
                SELECT estado, id_canilla
                FROM barril
                WHERE id_barril = $1
                FOR UPDATE
            `, [id_barril]);
            const barril = barrilCheck.rows[0];
            if (barril && barril.estado === 'Conectado') {
                throw new RechazoConexion(409,
                    `El barril ${id_barril} ya está conectado en la canilla ${barril.id_canilla}. Retiralo de esa canilla antes de conectarlo en otra.`);
            }
            if (barril && barril.estado === 'Agotado') {
                throw new RechazoConexion(409, `El barril ${id_barril} está agotado y no se puede volver a conectar.`);
            }

            // 4. Si la canilla está libre, procedemos a hacer el UPDATE con los datos del empleado
            const result = await client.query(`
                UPDATE barril
                SET estado = 'Conectado',
                    id_canilla = $2,
                    id_empleado_conexion = $3,
                    fecha_conexion = now(),
                    fecha_desconexion = NULL
                WHERE id_barril = $1 AND estado <> 'Retirado'
            `, [id_barril, id_canilla, id_empleado_conexion]);

            if (result.rowCount === 0) {
                throw new RechazoConexion(404, "Barril no encontrado o se encuentra 'Retirado'.");
            }
            // 5. Al salir sin errores, withTransaction confirma (COMMIT).
        });

        await invalidarCacheStock();

        res.status(200).json({ message: "Barril conectado exitosamente." });
    } catch (error) {
        // Cualquier error ya provocó ROLLBACK dentro de withTransaction.
        if (error instanceof RechazoConexion) {
            return res.status(error.status).json({ error: error.message });
        }
        if (error.code === PG_UNIQUE_VIOLATION) {
            return res.status(409).json({ error: "La canilla ya tiene un barril conectado." });
        }
        console.error("Error al conectar el barril:", error);
        res.status(500).json({ error: "Error interno del servidor al conectar el barril." });
    }
};

module.exports = {
    getBarriles,
    retirarBarril,
    conectarBarril
};
