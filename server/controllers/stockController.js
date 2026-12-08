const stockService = require('../services/stockService');
const { responderError } = require('./manejoErrores');

/**
 * Controlador HTTP del módulo de stock: solo traduce pedido ↔ servicio.
 * Validación, transacción y errores de la base: services/stockService.js.
 */
const manejar = (contexto, fn, status = 200) => async (req, res) => {
    try {
        const resultado = await fn(req);
        if (status === 204) return res.status(204).send();
        return res.status(status).json(resultado);
    } catch (error) {
        return responderError(res, error, contexto);
    }
};

const getStockResumen = manejar('Stock resumen', () => stockService.resumen());
const getDeposito = manejar('Stock depósito', async () => ({ data: await stockService.deposito() }));
const getCatalogo = manejar('Stock catálogo', async () => ({ data: await stockService.catalogo() }));
const getMovimientos = manejar('Stock movimientos', (req) => stockService.movimientos(req.query));

const registrarRecepcion = manejar('Recepción',
    async (req) => ({ ok: true, recepcion: await stockService.registrarRecepcion(req.usuario, req.body) }), 201);

const cambiarBarril = manejar('Cambiar barril',
    async (req) => ({ ok: true, cambio: await stockService.cambiarBarril(req.usuario, req.params.id, req.body) }));

module.exports = { getStockResumen, getDeposito, getCatalogo, getMovimientos, registrarRecepcion, cambiarBarril, manejar };
