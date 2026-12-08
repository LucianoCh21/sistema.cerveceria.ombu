const { query } = require('../config/db');

/**
 * Repositorio de Tarjetas NFC (OmbuDB, PostgreSQL)
 */
class TarjetaRepository {
    async findById(idTarjeta) {
        const result = await query(`
                SELECT 
                    t.id_tarjeta,
                    t.saldo_actual,
                    t.estado AS estado_tarjeta,
                    c.id_cliente,
                    c.nombre,
                    c.apellido
                FROM tarjetanfc t
                LEFT JOIN cliente c ON t.id_cliente = c.id_cliente
                WHERE t.id_tarjeta = $1
            `, [idTarjeta]);
        return result.rows[0] || null;
    }

    async findAll() {
        const result = await query(`
            SELECT 
                t.id_tarjeta AS uid,
                t.id_tarjeta,
                t.saldo_actual AS saldo,
                t.estado,
                t.id_cliente,
                c.nombre,
                c.apellido,
                CASE 
                    WHEN t.id_cliente IS NULL THEN 'Consumidor Final (Anónima)'
                    ELSE CONCAT(c.nombre, ' ', c.apellido)
                END AS titular,
                CASE 
                    WHEN t.id_cliente IS NULL THEN 'Anónima'
                    ELSE 'Nominada'
                END AS tipo
            FROM tarjetanfc t
            LEFT JOIN cliente c ON t.id_cliente = c.id_cliente
            -- NULLS LAST: en SQL Server los NULL van al final en un DESC; en PostgreSQL, al principio.
            ORDER BY t.id_cliente DESC NULLS LAST, t.id_tarjeta ASC
        `);
        return result.rows;
    }

    async debitarSaldo(client, idTarjeta, monto) {
        // Débito condicional en una sola sentencia: si no alcanza el saldo no actualiza nada.
        const result = await client.query(`
            UPDATE tarjetanfc
            SET saldo_actual = saldo_actual - $2
            WHERE id_tarjeta = $1 AND saldo_actual >= $2 AND estado = 'Activa'
            RETURNING id_tarjeta, saldo_actual, id_cliente
        `, [idTarjeta, monto]);
        return result.rows[0] || null;
    }

    /** Bloquea la tarjeta para la recarga (FOR UPDATE): una recarga y un despacho simultáneos quedan en fila. */
    async findParaRecarga(client, idTarjeta) {
        const result = await client.query(
            'SELECT id_tarjeta, saldo_actual, estado FROM tarjetanfc WHERE id_tarjeta = $1 FOR UPDATE',
            [idTarjeta]
        );
        return result.rows[0] || null;
    }

    async acreditarSaldo(client, idTarjeta, monto) {
        const result = await client.query(`
            UPDATE tarjetanfc
            SET saldo_actual = saldo_actual + $2
            WHERE id_tarjeta = $1 AND estado = 'Activa'
            RETURNING id_tarjeta, saldo_actual
        `, [idTarjeta, monto]);
        return result.rows[0] || null;
    }

    async insertarRecarga(client, { idTarjeta, idEmpleado, monto, medioPago }) {
        const result = await client.query(`
            INSERT INTO recarga (id_tarjeta, id_empleado, monto, medio_pago, fecha_hora)
            VALUES ($1, $2, $3, $4, now())
            RETURNING id_recarga, fecha_hora
        `, [idTarjeta, idEmpleado, monto, medioPago]);
        return result.rows[0];
    }
}

module.exports = new TarjetaRepository();
