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

// Muro de canillas: personal con stock.ver y la terminal de la canilla
router.get('/', autorizar('stock.ver', 'despachos.operar'), getCanillas);
router.get('/:id', autorizar('stock.ver', 'despachos.operar'), getCanillaById);

// Alta, edición y baja de canillas: mismo permiso que operar barriles (Admin y Encargado)
router.post('/', autorizar('barriles.operar'), createCanilla);
router.put('/:id', autorizar('barriles.operar'), updateCanilla);
router.delete('/:id', autorizar('barriles.operar'), deleteCanilla);

module.exports = router;
