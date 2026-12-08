const authService = require('../services/authService');
const { REFRESH_TOKEN_TTL_SEG } = require('../config/seguridad');
const { responderError } = require('./manejoErrores');

// Cookie del refresh: httpOnly (JavaScript no la lee), Secure, SameSite=Strict y solo para /api/auth.
const COOKIE_REFRESH = 'ombu_refresh';
const opcionesCookie = () => ({
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: '/api/auth',
    maxAge: REFRESH_TOKEN_TTL_SEG * 1000
});

/** Envía el JWT de acceso en el cuerpo y el refresh en la cookie (nunca en el cuerpo). */
const responderSesion = (res, sesion, status = 200) => {
    res.cookie(COOKIE_REFRESH, sesion.refreshToken, opcionesCookie());
    return res.status(status).json({
        ok: true,
        access_token: sesion.accessToken,
        token_type: 'Bearer',
        expires_in: sesion.expiraEn,
        usuario: sesion.usuario
    });
};

const borrarCookie = (res) => {
    const { maxAge, ...opciones } = opcionesCookie();
    res.clearCookie(COOKIE_REFRESH, opciones);
};

const login = async (req, res) => {
    try {
        const { email, password } = req.body || {};
        const sesion = await authService.login({ email, password, ip: req.ip });
        return responderSesion(res, sesion);
    } catch (error) {
        return responderError(res, error, 'Auth login');
    }
};

const refresh = async (req, res) => {
    try {
        const sesion = await authService.refrescar(req.cookies?.[COOKIE_REFRESH]);
        return responderSesion(res, sesion);
    } catch (error) {
        if (error.status === 401) borrarCookie(res);
        return responderError(res, error, 'Auth refresh');
    }
};

const logout = async (req, res) => {
    await authService.logout(req.cookies?.[COOKIE_REFRESH]);
    borrarCookie(res);
    return res.status(204).send();
};

const me = async (req, res) => {
    try {
        const usuario = await authService.me(req.usuario.id);
        return res.status(200).json({ ok: true, usuario });
    } catch (error) {
        return responderError(res, error, 'Auth me');
    }
};

const cambiarPassword = async (req, res) => {
    try {
        const { actual, nueva } = req.body || {};
        const sesion = await authService.cambiarPasswordPropia(req.usuario.id, { actual, nueva });
        return responderSesion(res, sesion);
    } catch (error) {
        return responderError(res, error, 'Auth cambiar password');
    }
};

module.exports = { login, refresh, logout, me, cambiarPassword, COOKIE_REFRESH };
