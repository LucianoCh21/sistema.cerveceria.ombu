const { query } = require('../config/db');
const stockService = require('../services/stockService');
const { manejar } = require('./stockController');

/**
 * Barriles. Las operaciones de stock delegan en services/stockService.js, que llama a las
 * funciones de la base (db/postgres/002_stock.sql y 006_stock_api.sql): no hay reglas de
 * stock en Node. El empleado que opera sale del usuario logueado (JWT).
 */

/** Barriles que no están Retirados (consulta). */
const getBarriles = async (req, res) => {
    try {
        // ORDER BY explícito: PostgreSQL no garantiza orden.
        const result = await query("SELECT * FROM barril WHERE estado <> 'Retirado' ORDER BY id_barril");
        res.status(200).json(result.rows);
    } catch (error) {
        console.error("Error al obtener los barriles:", error);
        res.status(500).json({ error: "Error interno del servidor al obtener barriles." });
    }
};

/** Conecta un barril En depósito en una canilla libre (sp_conectar_barril). Canilla ocupada: 409. */
const conectarBarril = manejar('Conectar barril',
    async (req) => ({ ok: true, message: 'Barril conectado exitosamente.', conexion: await stockService.conectarBarril(req.usuario, req.body) }));

/** Desconecta sin reemplazar: con litros vuelve a En depósito, en cero queda Vacío (sp_desconectar_barril). */
const desconectarBarril = manejar('Desconectar barril',
    async (req) => ({ ok: true, barril: await stockService.desconectarBarril(req.usuario, req.params.id, req.body) }));

/** Ajuste de litros de un barril NO conectado, con motivo (sp_ajustar_litros_barril). */
const ajustarBarril = manejar('Ajuste de barril',
    async (req) => ({ ok: true, ajuste: await stockService.ajustarBarril(req.usuario, req.params.id, req.body) }));

/**
 * Baja lógica (sp_retirar_barril): Retirado si quedan litros, Vacío si no. Solo barriles en
 * depósito. El motivo va en el cuerpo ({ motivo }) o en ?motivo=.
 */
const retirarBarril = manejar('Retirar barril',
    async (req) => ({
        ok: true,
        retiro: await stockService.retirarBarril(req.usuario, req.params.id, { motivo: (req.body && req.body.motivo) || req.query.motivo })
    }));

module.exports = { getBarriles, conectarBarril, desconectarBarril, ajustarBarril, retirarBarril };
