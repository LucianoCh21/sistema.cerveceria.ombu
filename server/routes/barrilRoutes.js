const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const barrilController = require('../controllers/barrilController');

router.get('/', autorizar('stock.ver'), barrilController.getBarriles);
// Conectar en una canilla libre / desconectar sin reemplazar
router.post('/conectar', autorizar('barriles.operar'), barrilController.conectarBarril);
router.post('/:id/desconectar', autorizar('barriles.operar'), barrilController.desconectarBarril);
// Ajuste de litros (no conectado) y baja lógica: Retirado si quedan litros, Vacío si no
router.post('/:id/ajuste', autorizar('stock.ajustar'), barrilController.ajustarBarril);
router.delete('/:id', autorizar('stock.ajustar'), barrilController.retirarBarril);

module.exports = router;
