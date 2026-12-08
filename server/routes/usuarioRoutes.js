const express = require('express');
const { autorizar } = require('../middleware/auth');
const usuarioController = require('../controllers/usuarioController');

const router = express.Router();
router.use(autorizar('usuarios.gestionar'));

router.get('/', usuarioController.listar);
router.post('/', usuarioController.crear);
router.patch('/:id', usuarioController.actualizar);
router.post('/:id/reset-password', usuarioController.resetearPassword);

module.exports = router;
