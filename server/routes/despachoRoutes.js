const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const despachoController = require('../controllers/despachoController');

// POST /api/despachos -> Registrar despacho, debitar saldo y publicar a RabbitMQ (Terminal)
router.post('/', autorizar('despachos.operar'), despachoController.crearDespacho);

// GET /api/despachos/:id/comprobante -> PDF. Público, pero exige el enlace firmado que devuelve el despacho.
router.get('/:id/comprobante', despachoController.obtenerComprobante);

module.exports = router;
