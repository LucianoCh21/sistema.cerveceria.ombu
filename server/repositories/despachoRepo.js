const { query } = require('../config/db');

/**
 * Repositorio de Despachos y Operaciones Transaccionales (OmbuDB, PostgreSQL)
 * Los métodos que reciben `client` corren dentro de la transacción del despacho
 * (ver withTransaction en config/db.js).
 */
class DespachoRepository {
    async getBarrilActivoPorCanilla(client, idCanilla) {
        // Padlet 2: FOR UPDATE retiene la fila del barril hasta el commit, así un segundo
        // despacho concurrente espera y relee litros_restantes ya descontados (sin sobreventa).
        // fecha_desconexion IS NULL coincide con el filtro de uq_barril_canilla_conectado.
        const result = await client.query(`
            SELECT b.id_barril, b.id_cerveza, b.litros_restantes, b.estado, ce.nombre AS nombre_cerveza
            FROM barril b
            JOIN cerveza ce ON b.id_cerveza = ce.id_cerveza
            WHERE b.id_canilla = $1 AND b.estado = 'Conectado' AND b.fecha_desconexion IS NULL
            FOR UPDATE OF b
        `, [Number(idCanilla)]);
        return result.rows[0] || null;
    }

    async getPrecioYFormatoVigente(client, idCerveza, idFormato) {
        const result = await client.query(`
            SELECT fs.nombre, fs.mililitros, pc.precio
            FROM formatoservicio fs
            JOIN preciocerveza pc ON pc.id_formato = fs.id_formato
            WHERE fs.id_formato = $2
              AND pc.id_cerveza = $1
              AND pc.vigente_hasta IS NULL
        `, [idCerveza, idFormato]);
        return result.rows[0] || null;
    }

    /**
     * Informa al trigger de auditoría (002_stock.sql) que el próximo cambio de litros
     * es un Despacho, con su canilla e id. Sin esto el movimiento quedaría como 'Ajuste'.
     * El contexto dura hasta el fin de la transacción (set_config(..., true)).
     */
    async marcarContextoStockDespacho(client, idCanilla, idDespacho, idUsuario = null) {
        // ombu.stock_usuario (006_stock_api.sql): el usuario Terminal que despachó.
        await client.query(
            "SELECT fn_stock_ctx_set($1, NULL, $2, $3, NULL, $4), set_config('ombu.stock_usuario', $5, true)",
            ['Despacho', Number(idCanilla), idDespacho, `Despacho #${idDespacho}`, idUsuario ? String(idUsuario) : '']
        );
    }

    async descontarLitrosBarril(client, idBarril, volumenLitros) {
        return client.query(`
            UPDATE barril
            SET litros_restantes = CASE WHEN (litros_restantes - $2) < 0 THEN 0.00 ELSE (litros_restantes - $2) END,
                estado = CASE WHEN (litros_restantes - $2) <= 0 THEN 'Agotado' ELSE 'Conectado' END,
                fecha_desconexion = CASE WHEN (litros_restantes - $2) <= 0 THEN now() ELSE NULL END
            WHERE id_barril = $1
        `, [idBarril, volumenLitros]);
    }

    async insertarDespacho(client, datos) {
        const { idTarjeta, idCanilla, idBarril, idFormato, mlServidos, precioCobrado } = datos;
        const result = await client.query(`
            INSERT INTO despacho (
                id_tarjeta, id_canilla, id_barril, id_formato,
                mililitros_servidos, precio_cobrado, monto_compensacion,
                fecha_hora, estado
            )
            VALUES ($1, $2, $3, $4, $5, $6, 0.00, now(), 'Exitoso')
            RETURNING id_despacho, fecha_hora
        `, [idTarjeta, Number(idCanilla), idBarril, idFormato, mlServidos, precioCobrado]);
        return result.rows[0];
    }

    async insertarOutbox(client, tipo, payload) {
        return client.query(
            'INSERT INTO eventooutbox (tipo, payload) VALUES ($1, $2)',
            [tipo, JSON.stringify(payload)]
        );
    }

    async findDespachoById(idDespacho) {
        const result = await query(`
                SELECT 
                    d.id_despacho,
                    d.mililitros_servidos,
                    d.precio_cobrado,
                    d.monto_compensacion,
                    d.fecha_hora,
                    d.id_canilla,
                    d.id_barril,
                    d.id_formato,
                    f.nombre AS formato_nombre,
                    cz.nombre AS cerveza_nombre,
                    t.id_tarjeta,
                    t.saldo_actual,
                    c.id_cliente,
                    c.nombre AS cliente_nombre,
                    c.apellido AS cliente_apellido
                FROM despacho d
                INNER JOIN formatoservicio f ON d.id_formato = f.id_formato
                INNER JOIN barril b ON d.id_barril = b.id_barril
                INNER JOIN cerveza cz ON b.id_cerveza = cz.id_cerveza
                INNER JOIN tarjetanfc t ON d.id_tarjeta = t.id_tarjeta
                LEFT JOIN cliente c ON t.id_cliente = c.id_cliente
                WHERE d.id_despacho = $1
            `, [String(idDespacho)]);
        return result.rows[0] || null;
    }

    async getFormatosYPreciosPorCanilla(idCanilla) {
        let idCerveza = null;
        let nombreCerveza = null;

        if (idCanilla) {
            const canillaResult = await query(`
                    SELECT b.id_cerveza, ce.nombre as nombre_cerveza
                    FROM canilla c
                    LEFT JOIN barril b ON c.id_canilla = b.id_canilla AND b.estado = 'Conectado'
                    LEFT JOIN cerveza ce ON b.id_cerveza = ce.id_cerveza
                    WHERE c.id_canilla = $1
                `, [idCanilla]);
            if (canillaResult.rows.length === 0) {
                return { idCanilla, canillaEncontrada: false, sinBarril: true, idCerveza: null, nombreCerveza: null, formatos: [] };
            }
            idCerveza = canillaResult.rows[0].id_cerveza;
            nombreCerveza = canillaResult.rows[0].nombre_cerveza;
            // Canilla sin barril conectado: no hay cerveza que vender, así que no se listan precios
            // (antes se devolvían los de todas las cervezas).
            if (!idCerveza) {
                return { idCanilla, canillaEncontrada: true, sinBarril: true, idCerveza: null, nombreCerveza: null, formatos: [] };
            }
        }

        const parametros = [];
        let queryPrecios = `
            SELECT 
                fs.id_formato AS id,
                fs.nombre,
                fs.mililitros AS ml,
                pc.precio AS precio,
                CASE 
                    WHEN fs.mililitros <= 300 THEN '🍺'
                    WHEN fs.mililitros <= 600 THEN '🍻'
                    ELSE '🛢️'
                END AS icon
            FROM formatoservicio fs
            JOIN preciocerveza pc ON fs.id_formato = pc.id_formato 
                AND pc.vigente_hasta IS NULL
        `;

        if (idCerveza) {
            parametros.push(idCerveza);
            queryPrecios += ` WHERE pc.id_cerveza = $1`;
        }

        queryPrecios += ` ORDER BY fs.mililitros ASC`;

        const result = await query(queryPrecios, parametros);
        return {
            idCanilla,
            idCerveza,
            nombreCerveza,
            formatos: result.rows
        };
    }
}

module.exports = new DespachoRepository();
