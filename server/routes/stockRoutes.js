const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const stockController = require('../controllers/stockController');

// Consulta (Admin, Encargado y Cajero)
router.get('/resumen', autorizar('stock.ver'), stockController.getStockResumen);
router.get('/deposito', autorizar('stock.ver'), stockController.getDeposito);
router.get('/movimientos', autorizar('stock.ver'), stockController.getMovimientos);

// Recepción de barriles (Admin y Encargado)
router.get('/catalogo', autorizar('stock.recepcionar'), stockController.getCatalogo);
router.post('/recepciones', autorizar('stock.recepcionar'), stockController.registrarRecepcion);

module.exports = router;
