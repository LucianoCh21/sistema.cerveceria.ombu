const usuarioRepo = require('../repositories/usuarioRepo');
const authService = require('./authService');
const { registrarAcceso } = require('../repositories/auditoriaRepo');

const error = (status, codigo, mensaje) => Object.assign(new Error(mensaje), { status, codigo });
const EMAIL_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_INT = 2147483647;

const parsearId = (valor, nombre = 'id') => {
    const n = typeof valor === 'string' && /^\d+$/.test(valor) ? Number(valor) : valor;
    if (!Number.isInteger(n) || n <= 0 || n > MAX_INT) throw error(400, 'ID_INVALIDO', `El ${nombre} no es válido.`);
    return n;
};

const resolverRol = async (rol) => {
    if (typeof rol !== 'string' || !rol.trim()) throw error(400, 'ROL_INVALIDO', 'Indicá el rol.');
    const encontrado = await usuarioRepo.findRolPorNombre(rol.trim());
    if (!encontrado) throw error(400, 'ROL_INVALIDO', `El rol "${rol}" no existe.`);
    return encontrado;
};

/** Traduce violaciones de restricciones de la tabla usuario a errores claros. */
const traducirErrorBase = (err) => {
    if (err.code === '23505' && /email/.test(err.constraint || '')) return error(409, 'EMAIL_EN_USO', 'Ya existe un usuario con ese email.');
    if (err.code === '23505' && /empleado/.test(err.constraint || '')) return error(409, 'EMPLEADO_CON_USUARIO', 'Ese empleado ya tiene un usuario.');
    if (err.code === '23503') return error(400, 'EMPLEADO_INEXISTENTE', 'El empleado indicado no existe.');
    return err;
};

const auditar = (admin, accion, idUsuario) => registrarAcceso({
    idUsuario: admin.id, accion, recurso: `usuario:${idUsuario}`, ip: admin.ip, resultado: 'ok'
});

class UsuarioService {
    listar() {
        return usuarioRepo.listar();
    }

    listarRoles() {
        return usuarioRepo.listarRoles();
    }

    async crear(admin, { nombre, email, rol, password, id_empleado }) {
        if (typeof nombre !== 'string' || !nombre.trim() || nombre.trim().length > 120) {
            throw error(400, 'NOMBRE_INVALIDO', 'El nombre es obligatorio (hasta 120 caracteres).');
        }
        if (typeof email !== 'string' || !EMAIL_VALIDO.test(email.trim()) || email.trim().length > 120) {
            throw error(400, 'EMAIL_INVALIDO', 'El email no es válido.');
        }
        const rolEncontrado = await resolverRol(rol);
        const idEmpleado = id_empleado === undefined || id_empleado === null || id_empleado === '' ? null : parsearId(id_empleado, 'empleado');
        if (rolEncontrado.nombre === 'Terminal' && idEmpleado !== null) {
            throw error(400, 'TERMINAL_CON_EMPLEADO', 'Un usuario Terminal es un dispositivo: no se vincula a un empleado.');
        }
        const passwordHash = await authService.hashPassword(password);
        try {
            const usuario = await usuarioRepo.crear({
                nombre: nombre.trim(), email: email.trim().toLowerCase(), passwordHash, idRol: rolEncontrado.id_rol, idEmpleado
            });
            await auditar(admin, 'usuario_creado', usuario.id_usuario);
            return usuario;
        } catch (err) {
            throw traducirErrorBase(err);
        }
    }

    /** Cambia el rol y/o activa/desactiva. Cierra las sesiones del usuario afectado. */
    async actualizar(admin, idParam, { rol, activo }) {
        const id = parsearId(idParam);
        if (rol === undefined && activo === undefined) throw error(400, 'SIN_CAMBIOS', 'Indicá rol o activo.');
        if (activo !== undefined && typeof activo !== 'boolean') throw error(400, 'ACTIVO_INVALIDO', 'activo debe ser true o false.');
        if (id === admin.id) {
            throw error(409, 'CAMBIO_PROPIO', 'No podés cambiar tu propio rol ni desactivarte: pedíselo a otro administrador.');
        }
        const actual = await usuarioRepo.findById(id);
        if (!actual) throw error(404, 'USUARIO_NO_ENCONTRADO', 'Usuario no encontrado.');
        const rolEncontrado = rol !== undefined ? await resolverRol(rol) : null;
        if (rolEncontrado && rolEncontrado.nombre === 'Terminal' && actual.id_empleado !== null) {
            throw error(400, 'TERMINAL_CON_EMPLEADO', 'Un usuario vinculado a un empleado no puede pasar a Terminal.');
        }
        await usuarioRepo.actualizar(id, { idRol: rolEncontrado?.id_rol, activo });
        await authService.cerrarSesionesDeUsuario(id);
        await auditar(admin, rolEncontrado ? 'usuario_cambio_rol' : (activo ? 'usuario_activado' : 'usuario_desactivado'), id);
        return usuarioRepo.findById(id);
    }

    async resetearPassword(admin, idParam, { password }) {
        const id = parsearId(idParam);
        const passwordHash = await authService.hashPassword(password);
        const filas = await usuarioRepo.actualizarPassword(id, passwordHash);
        if (filas === 0) throw error(404, 'USUARIO_NO_ENCONTRADO', 'Usuario no encontrado.');
        await authService.cerrarSesionesDeUsuario(id);
        await auditar(admin, 'usuario_reset_password', id);
    }
}

module.exports = new UsuarioService();
