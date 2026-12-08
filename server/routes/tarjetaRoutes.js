const express = require('express');
const { autorizar } = require('../middleware/auth');
const recargaController = require('../controllers/recargaController');

const router = express.Router();

// POST /api/tarjetas/:id/recargas -> Recarga de saldo (Cajero, Encargado y Admin)
router.post('/:id/recargas', autorizar('tarjetas.recargar'), recargaController.crearRecarga);

module.exports = router;
