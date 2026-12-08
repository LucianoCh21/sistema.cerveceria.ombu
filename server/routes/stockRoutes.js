const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const stockController = require('../controllers/stockController');

router.get('/resumen', autorizar('stock.ver'), stockController.getStockResumen);

module.exports = router;
