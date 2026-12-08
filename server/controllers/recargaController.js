const recargaService = require('../services/recargaService');
const { responderError } = require('./manejoErrores');

const crearRecarga = async (req, res) => {
    try {
        const { monto, medio_pago } = req.body || {};
        const recarga = await recargaService.recargar({
            idTarjeta: req.params.id, monto, medioPago: medio_pago, usuario: req.usuario
        });
        return res.status(201).json({ ok: true, recarga });
    } catch (error) {
        return responderError(res, error, 'Recarga');
    }
};

module.exports = { crearRecarga };
