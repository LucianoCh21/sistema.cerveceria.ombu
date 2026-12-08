const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const {
    getCanillas,
    getCanillaById,
    createCanilla,
    updateCanilla,
    deleteCanilla
} = require('../controllers/canillaController');
const { cambiarBarril } = require('../controllers/stockController');

// Muro de canillas: personal con stock.ver y la terminal de la canilla
router.get('/', autorizar('stock.ver', 'despachos.operar'), getCanillas);
router.get('/:id', autorizar('stock.ver', 'despachos.operar'), getCanillaById);

// Alta, edición y baja de canillas: mismo permiso que operar barriles (Admin y Encargado)
router.post('/', autorizar('barriles.operar'), createCanilla);
router.put('/:id', autorizar('barriles.operar'), updateCanilla);
router.delete('/:id', autorizar('barriles.operar'), deleteCanilla);

// Cambiar el barril conectado por uno del depósito (sp_cambiar_barril_canilla)
router.post('/:id/cambiar-barril', autorizar('barriles.operar'), cambiarBarril);

module.exports = router;
