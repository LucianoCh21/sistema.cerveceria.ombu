const express = require('express');
const router = express.Router();
const { autorizar } = require('../middleware/auth');
const nfcController = require('../controllers/nfcController');

// POST /api/nfc/autenticar -> Aproximación y validación de tarjeta NFC (Inicia TTL 45s en Redis)
router.post('/autenticar', autorizar('despachos.operar'), nfcController.autenticarTarjeta);

// GET /api/nfc/sesion/:uid -> Comprobación de estado de sesión efímera
router.get('/sesion/:uid', autorizar('despachos.operar'), nfcController.consultarSesion);

// GET /api/nfc/tarjetas -> Listado de tarjetas (para recargas; la terminal no lo usa)
router.get('/tarjetas', autorizar('tarjetas.recargar'), nfcController.getTarjetas);

// GET /api/nfc/formatos -> Formatos de servicio y precios vigentes según canilla/cerveza
router.get('/formatos', autorizar('despachos.operar'), nfcController.getFormatosYPrecios);

module.exports = router;
