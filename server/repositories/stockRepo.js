const { query } = require('../config/db');

/**
 * Repositorio del módulo de stock (PostgreSQL). La lógica de negocio vive en la base
 * (db/postgres/002_stock.sql y 006_stock_api.sql): acá solo se llaman sus funciones,
 * se insertan las filas de la recepción y se leen las vistas.
 * Los métodos que reciben `client` corren dentro de una transacción (withTransaction).
 */
class StockRepository {
    /**
     * Deja en la transacción el usuario que opera: los triggers de auditoría lo copian
     * a movimientostockbarril.id_usuario. set_config(..., true) dura hasta el COMMIT.
     */
    async marcarUsuario(client, idUsuario) {
        await client.query("SELECT set_config('ombu.stock_usuario', $1, true)", [idUsuario ? String(idUsuario) : '']);
    }

    // ---------------- Recepción ----------------

    async insertarRecepcion(client, { idProveedor, idEmpleado, numeroRemito, observaciones }) {
        const r = await client.query(`
            INSERT INTO recepcionbarriles (id_proveedor, id_empleado, numero_remito, observaciones)
            VALUES ($1, $2, $3, $4)
            RETURNING id_recepcion, id_proveedor, id_empleado, numero_remito, observaciones, fecha_recepcion, estado
        `, [idProveedor, idEmpleado, numeroRemito, observaciones]);
        return r.rows[0];
    }

    /** Barril nuevo, completo y En depósito (sin canilla ni datos de conexión). */
    async insertarBarrilEnDeposito(client, { idCerveza, litros }) {
        const r = await client.query(`
            INSERT INTO barril (id_cerveza, id_canilla, id_empleado_conexion, litros_totales, litros_restantes,
                                fecha_conexion, fecha_desconexion, estado)
            VALUES ($1, NULL, NULL, $2, $2, NULL, NULL, 'En depósito')
            RETURNING id_barril, id_cerveza, litros_totales, estado
        `, [idCerveza, litros]);
        return r.rows[0];
    }

    /** El trigger trg_detallerecepcionbarril_registrar_movimiento valida el barril y registra el movimiento. */
    async insertarDetalle(client, { idRecepcion, idBarril, litros, lote }) {
        const r = await client.query(`
            INSERT INTO detallerecepcionbarril (id_recepcion, id_barril, litros_recibidos, lote_proveedor)
            VALUES ($1, $2, $3, $4)
            RETURNING id_detalle
        `, [idRecepcion, idBarril, litros, lote]);
        return r.rows[0];
    }

    // ---------------- Operaciones sobre barriles (funciones de la base) ----------------

    async cambiarBarril(client, { idCanilla, idBarril, idEmpleado, motivo }) {
        const r = await client.query('SELECT * FROM sp_cambiar_barril_canilla($1, $2, $3, $4)', [idCanilla, idBarril, idEmpleado, motivo]);
        return r.rows[0];
    }

    async conectarBarril(client, { idCanilla, idBarril, idEmpleado, motivo }) {
        const r = await client.query('SELECT * FROM sp_conectar_barril($1, $2, $3, $4)', [idCanilla, idBarril, idEmpleado, motivo]);
        return r.rows[0];
    }

    async desconectarBarril(client, { idBarril, idEmpleado, motivo }) {
        const r = await client.query('SELECT * FROM sp_desconectar_barril($1, $2, $3)', [idBarril, idEmpleado, motivo]);
        return r.rows[0];
    }

    async ajustarBarril(client, { idBarril, litros, idEmpleado, motivo }) {
        const r = await client.query('SELECT * FROM sp_ajustar_litros_barril($1, $2, $3, $4)', [idBarril, litros, idEmpleado, motivo]);
        return r.rows[0];
    }

    async retirarBarril(client, { idBarril, idEmpleado, motivo }) {
        const r = await client.query('SELECT * FROM sp_retirar_barril($1, $2, $3)', [idBarril, idEmpleado, motivo]);
        return r.rows[0];
    }

    // ---------------- Consultas ----------------

    async resumenPorCerveza() {
        const r = await query(`
            SELECT id_cerveza, cerveza, estilo, stock_minimo_litros,
                   litros_en_deposito, litros_conectados, litros_disponibles,
                   barriles_en_deposito, barriles_conectados, barriles_vacios,
                   barriles_agotados_legacy, barriles_retirados, alerta_stock
            FROM vw_stock_cervezas
            ORDER BY CASE alerta_stock WHEN 'SIN STOCK' THEN 0 WHEN 'STOCK BAJO' THEN 1 ELSE 2 END, cerveza
        `);
        return r.rows;
    }

    async barrilesEnDeposito() {
        const r = await query(`
            SELECT b.id_barril, b.id_cerveza, ce.nombre AS cerveza, e.nombre AS estilo,
                   b.litros_totales, b.litros_restantes, b.estado,
                   d.lote_proveedor, rb.numero_remito, rb.fecha_recepcion, p.nombre AS proveedor
            FROM barril b
            JOIN cerveza ce ON ce.id_cerveza = b.id_cerveza
            JOIN estilocerveza e ON e.id_estilo = ce.id_estilo
            LEFT JOIN detallerecepcionbarril d ON d.id_barril = b.id_barril
            LEFT JOIN recepcionbarriles rb ON rb.id_recepcion = d.id_recepcion
            LEFT JOIN proveedor p ON p.id_proveedor = rb.id_proveedor
            WHERE b.estado = 'En depósito' AND b.litros_restantes > 0
            ORDER BY ce.nombre, b.id_barril
        `);
        return r.rows;
    }

    async catalogoRecepcion() {
        const r = await query(`
            SELECT p.id_proveedor, p.nombre AS proveedor,
                   COALESCE(json_agg(json_build_object('id_cerveza', c.id_cerveza, 'nombre', c.nombre)
                            ORDER BY c.nombre) FILTER (WHERE c.id_cerveza IS NOT NULL), '[]') AS cervezas
            FROM proveedor p
            LEFT JOIN cerveza c ON c.id_proveedor = p.id_proveedor
            GROUP BY p.id_proveedor, p.nombre
            ORDER BY p.nombre
        `);
        return r.rows;
    }

    /**
     * Historial con filtros opcionales y paginado. Los filtros llegan validados;
     * se arman con parámetros ($n), nunca concatenando valores.
     */
    async movimientos({ desde, hasta, idBarril, idCerveza, tipo, limite, desplazamiento }) {
        const condiciones = [];
        const params = [];
        const agregar = (sql, valor) => { params.push(valor); condiciones.push(sql.replace('?', `$${params.length}`)); };
        if (desde) agregar('m.fecha_hora >= ?', desde);
        if (hasta) agregar('m.fecha_hora < ?', hasta);
        if (idBarril) agregar('m.id_barril = ?', idBarril);
        if (idCerveza) agregar('m.id_cerveza = ?', idCerveza);
        if (tipo) agregar('m.tipo_movimiento = ?', tipo);
        const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

        const total = await query(`SELECT count(*)::int AS total FROM movimientostockbarril m ${where}`, params);
        const filas = await query(`
            SELECT m.id_movimiento, m.fecha_hora, m.tipo_movimiento, m.id_barril, m.id_cerveza, ce.nombre AS cerveza,
                   m.litros_antes, m.litros_despues, m.delta_litros, m.id_canilla, ca.numero AS numero_canilla,
                   m.id_empleado, trim(e.nombre || ' ' || e.apellido) AS empleado,
                   m.id_usuario, u.email AS usuario,
                   m.id_recepcion, m.id_despacho, m.motivo, m.estado_anterior, m.estado_nuevo
            FROM movimientostockbarril m
            JOIN cerveza ce ON ce.id_cerveza = m.id_cerveza
            LEFT JOIN canilla ca ON ca.id_canilla = m.id_canilla
            LEFT JOIN empleado e ON e.id_empleado = m.id_empleado
            LEFT JOIN usuario u ON u.id_usuario = m.id_usuario
            ${where}
            ORDER BY m.fecha_hora DESC, m.id_movimiento DESC
            LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `, [...params, limite, desplazamiento]);
        return { total: total.rows[0].total, movimientos: filas.rows };
    }
}

module.exports = new StockRepository();
