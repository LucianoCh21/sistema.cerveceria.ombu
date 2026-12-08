const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const barrilController = require('../controllers/barrilController');

router.get('/', autorizar('stock.ver'), barrilController.getBarriles);
router.post('/conectar', autorizar('barriles.operar'), barrilController.conectarBarril);
// Retirar = baja lógica del barril ('Retirado')
router.delete('/:id', autorizar('stock.ajustar'), barrilController.retirarBarril);

module.exports = router;
