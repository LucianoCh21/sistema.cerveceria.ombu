const express = require('express');
const { rateLimit } = require('express-rate-limit');
const authController = require('../controllers/authController');
const { LOGIN_RATE_LIMIT } = require('../config/seguridad');

const router = express.Router();

// Límite de pedidos al login por IP (además del bloqueo por cuenta tras 5 intentos fallidos).
const limiteLogin = rateLimit({
    windowMs: LOGIN_RATE_LIMIT.ventanaMs,
    limit: LOGIN_RATE_LIMIT.maximo,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { ok: false, error: 'Demasiados intentos de ingreso. Esperá un minuto.', codigo: 'DEMASIADOS_INTENTOS' }
});

// Públicas (ver RUTAS_PUBLICAS en middleware/auth.js)
router.post('/login', limiteLogin, authController.login);
router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);

// Requieren JWT (protegerApi ya autenticó)
router.get('/me', authController.me);
router.put('/password', authController.cambiarPassword);

module.exports = router;
