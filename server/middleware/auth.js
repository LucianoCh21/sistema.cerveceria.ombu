/**
 * Middlewares de seguridad.
 *  - autenticar: exige un JWT de acceso válido (Authorization: Bearer <token>) → 401.
 *  - autorizar(...permisos): exige AL MENOS UNO de los permisos → 403 (y se audita).
 *  - protegerApi: aplica `autenticar` a todo /api salvo la lista explícita de rutas públicas.
 */
const { verificarAccessToken } = require('../services/authService');
const { registrarAcceso } = require('../repositories/auditoriaRepo');

/**
 * Rutas públicas (sin JWT). Cualquier ruta nueva queda protegida por defecto.
 * - health: monitoreo.
 * - login/refresh/logout: refresh y logout usan la cookie httpOnly, no el JWT.
 * - comprobante: lo protege una firma HMAC con vencimiento (ver services/comprobanteFirma.js).
 */
const RUTAS_PUBLICAS = [
    { metodo: 'GET', ruta: /^\/api\/health\/?$/ },
    { metodo: 'POST', ruta: /^\/api\/auth\/(login|refresh|logout)\/?$/ },
    { metodo: 'GET', ruta: /^\/api\/despachos\/[^/]+\/comprobante\/?$/ }
];

const esRutaPublica = (req) => {
    const ruta = req.originalUrl.split('?')[0];
    const metodo = req.method === 'HEAD' ? 'GET' : req.method;
    return req.method === 'OPTIONS' || RUTAS_PUBLICAS.some((p) => p.metodo === metodo && p.ruta.test(ruta));
};

const responderError = (res, status, codigo, mensaje) => res.status(status).json({ ok: false, error: mensaje, codigo });

const autenticar = (req, res, next) => {
    const cabecera = req.headers.authorization || '';
    const coincide = /^Bearer\s+(\S+)$/i.exec(cabecera.trim());
    if (!coincide) {
        return responderError(res, 401, 'NO_AUTENTICADO', 'Tenés que iniciar sesión.');
    }
    try {
        req.usuario = verificarAccessToken(coincide[1]);
        return next();
    } catch (err) {
        return responderError(res, err.status || 401, err.codigo || 'NO_AUTENTICADO', err.message);
    }
};

const autorizar = (...permisos) => async (req, res, next) => {
    if (!req.usuario) {
        return responderError(res, 401, 'NO_AUTENTICADO', 'Tenés que iniciar sesión.');
    }
    if (permisos.some((p) => req.usuario.permisos.includes(p))) {
        return next();
    }
    await registrarAcceso({
        idUsuario: req.usuario.id,
        accion: `sin_permiso:${permisos.join('|')}`,
        recurso: `${req.method} ${req.originalUrl.split('?')[0]}`,
        ip: req.ip,
        resultado: '403'
    });
    return responderError(res, 403, 'SIN_PERMISO', 'No tenés permiso para realizar esta acción.');
};

const protegerApi = (req, res, next) => (esRutaPublica(req) ? next() : autenticar(req, res, next));

module.exports = { autenticar, autorizar, protegerApi, esRutaPublica, RUTAS_PUBLICAS };
