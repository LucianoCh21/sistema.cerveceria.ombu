const usuarioService = require('../services/usuarioService');
const { responderError } = require('./manejoErrores');

const admin = (req) => ({ id: req.usuario.id, ip: req.ip });

const listar = async (req, res) => {
    try {
        return res.status(200).json({ ok: true, data: await usuarioService.listar() });
    } catch (error) {
        return responderError(res, error, 'Usuarios listar');
    }
};

const listarRoles = async (req, res) => {
    try {
        return res.status(200).json({ ok: true, data: await usuarioService.listarRoles() });
    } catch (error) {
        return responderError(res, error, 'Roles listar');
    }
};

const crear = async (req, res) => {
    try {
        const usuario = await usuarioService.crear(admin(req), req.body || {});
        return res.status(201).json({ ok: true, usuario });
    } catch (error) {
        return responderError(res, error, 'Usuarios crear');
    }
};

const actualizar = async (req, res) => {
    try {
        const { rol, activo } = req.body || {};
        const usuario = await usuarioService.actualizar(admin(req), req.params.id, { rol, activo });
        return res.status(200).json({ ok: true, usuario });
    } catch (error) {
        return responderError(res, error, 'Usuarios actualizar');
    }
};

const resetearPassword = async (req, res) => {
    try {
        await usuarioService.resetearPassword(admin(req), req.params.id, req.body || {});
        return res.status(204).send();
    } catch (error) {
        return responderError(res, error, 'Usuarios reset password');
    }
};

module.exports = { listar, listarRoles, crear, actualizar, resetearPassword };
