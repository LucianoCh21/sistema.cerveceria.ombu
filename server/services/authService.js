const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const usuarioRepo = require('../repositories/usuarioRepo');
const { registrarAcceso } = require('../repositories/auditoriaRepo');
const { guardarRefresh, consumirRefresh, revocarRefreshDeUsuario } = require('../config/redis');
const seg = require('../config/seguridad');

const JWT_OPCIONES = { algorithm: 'HS256', issuer: 'ombu-api', audience: 'ombu-panel' };

// Hash de una contraseña que no existe: si el email no está registrado se compara igual
// contra este hash, así la respuesta tarda lo mismo y no revela qué emails existen.
let hashFicticio = null;
const getHashFicticio = async () => {
    if (!hashFicticio) hashFicticio = await bcrypt.hash('ombu-usuario-inexistente', seg.BCRYPT_COSTO);
    return hashFicticio;
};

const error = (status, codigo, mensaje, extra = {}) => Object.assign(new Error(mensaje), { status, codigo, ...extra });
const MENSAJE_CREDENCIALES = 'Email o contraseña incorrectos.';

const hashRefresh = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** Valida largo mínimo y máximo (bcrypt solo usa los primeros 72 bytes). */
const validarPasswordNueva = (password) => {
    if (typeof password !== 'string' || password.length < seg.LARGO_MINIMO_PASSWORD) {
        throw error(400, 'PASSWORD_DEBIL', `La contraseña debe tener al menos ${seg.LARGO_MINIMO_PASSWORD} caracteres.`);
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
        throw error(400, 'PASSWORD_LARGA', 'La contraseña no puede superar los 72 caracteres.');
    }
};

const hashPassword = async (password) => {
    validarPasswordNueva(password);
    return bcrypt.hash(password, seg.BCRYPT_COSTO);
};

/** Datos del usuario que viajan en el JWT y en /me. */
const perfil = (usuario, permisos) => ({
    id: usuario.id_usuario,
    nombre: usuario.nombre,
    email: usuario.email,
    rol: usuario.rol,
    id_empleado: usuario.id_empleado,
    permisos
});

const emitirAccessToken = (usuario, permisos) => jwt.sign(
    {
        sub: String(usuario.id_usuario),
        nombre: usuario.nombre,
        rol: usuario.rol,
        id_empleado: usuario.id_empleado,
        permisos
    },
    seg.getJwtSecret(),
    { ...JWT_OPCIONES, expiresIn: seg.ACCESS_TOKEN_TTL_SEG }
);

/** Verifica un JWT de acceso. Lanza 401 (TOKEN_VENCIDO o NO_AUTENTICADO). */
const verificarAccessToken = (token) => {
    try {
        const datos = jwt.verify(token, seg.getJwtSecret(), { ...JWT_OPCIONES, algorithms: ['HS256'] });
        return {
            id: Number(datos.sub),
            nombre: datos.nombre,
            rol: datos.rol,
            id_empleado: datos.id_empleado ?? null,
            permisos: Array.isArray(datos.permisos) ? datos.permisos : []
        };
    } catch (err) {
        if (err.name === 'TokenExpiredError') throw error(401, 'TOKEN_VENCIDO', 'La sesión venció. Volvé a ingresar.');
        throw error(401, 'NO_AUTENTICADO', 'Tenés que iniciar sesión.');
    }
};

/** Emite el par (acceso + refresh) y guarda el refresh en Redis. */
const emitirSesion = async (usuario, permisos) => {
    const refreshToken = crypto.randomBytes(32).toString('base64url');
    try {
        await guardarRefresh(hashRefresh(refreshToken), usuario.id_usuario, seg.REFRESH_TOKEN_TTL_SEG);
    } catch (err) {
        throw error(503, 'SESIONES_NO_DISPONIBLES', 'No se pudo iniciar la sesión en este momento. Intentá de nuevo en unos segundos.');
    }
    return {
        accessToken: emitirAccessToken(usuario, permisos),
        expiraEn: seg.ACCESS_TOKEN_TTL_SEG,
        refreshToken,
        usuario: perfil(usuario, permisos)
    };
};

const minutosRestantes = (hasta) => Math.max(1, Math.ceil((new Date(hasta).getTime() - Date.now()) / 60000));

/**
 * Login con email y contraseña.
 * 401 genérico si el email no existe, la contraseña es mala o el usuario está inactivo.
 * 423 si la cuenta está bloqueada (o este intento la bloquea).
 */
const login = async ({ email, password, ip }) => {
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
        throw error(400, 'DATOS_INCOMPLETOS', 'Ingresá email y contraseña.');
    }
    const emailNormalizado = email.trim().slice(0, 120);
    const recurso = 'POST /api/auth/login';
    const usuario = await usuarioRepo.findParaLogin(emailNormalizado);

    if (!usuario) {
        await bcrypt.compare(password, await getHashFicticio());
        await registrarAcceso({ emailIntentado: emailNormalizado, accion: 'login_fallido', recurso, ip, resultado: '401' });
        throw error(401, 'CREDENCIALES_INVALIDAS', MENSAJE_CREDENCIALES);
    }

    if (usuario.bloqueado_hasta && new Date(usuario.bloqueado_hasta) > new Date()) {
        await registrarAcceso({ idUsuario: usuario.id_usuario, emailIntentado: emailNormalizado, accion: 'login_bloqueado', recurso, ip, resultado: '401' });
        throw error(423, 'CUENTA_BLOQUEADA',
            `La cuenta está bloqueada por intentos fallidos. Probá de nuevo en ${minutosRestantes(usuario.bloqueado_hasta)} min.`);
    }

    const passwordOk = await bcrypt.compare(password, usuario.password_hash);
    if (!passwordOk) {
        const estado = await usuarioRepo.registrarIntentoFallido(usuario.id_usuario, seg.MAX_INTENTOS_LOGIN, seg.BLOQUEO_LOGIN_MIN);
        const seBloqueo = estado && estado.bloqueado_hasta && new Date(estado.bloqueado_hasta) > new Date();
        await registrarAcceso({
            idUsuario: usuario.id_usuario, emailIntentado: emailNormalizado,
            accion: seBloqueo ? 'login_fallido_bloqueo' : 'login_fallido', recurso, ip, resultado: '401'
        });
        if (seBloqueo) {
            throw error(423, 'CUENTA_BLOQUEADA',
                `Demasiados intentos fallidos: la cuenta quedó bloqueada ${seg.BLOQUEO_LOGIN_MIN} min.`);
        }
        throw error(401, 'CREDENCIALES_INVALIDAS', MENSAJE_CREDENCIALES);
    }

    if (!usuario.activo) {
        await registrarAcceso({ idUsuario: usuario.id_usuario, emailIntentado: emailNormalizado, accion: 'login_inactivo', recurso, ip, resultado: '401' });
        throw error(401, 'CREDENCIALES_INVALIDAS', MENSAJE_CREDENCIALES);
    }

    const permisos = await usuarioRepo.permisosDeRol(usuario.id_rol);
    const sesion = await emitirSesion(usuario, permisos);
    await usuarioRepo.registrarLoginExitoso(usuario.id_usuario);
    await registrarAcceso({ idUsuario: usuario.id_usuario, emailIntentado: emailNormalizado, accion: 'login', recurso, ip, resultado: 'ok' });
    return sesion;
};

/**
 * Renueva la sesión con el refresh de la cookie. Rotación: el refresh usado deja de servir
 * y se emite uno nuevo. Rol y permisos se vuelven a leer de la base.
 */
const refrescar = async (refreshToken) => {
    if (!refreshToken || typeof refreshToken !== 'string') throw error(401, 'NO_AUTENTICADO', 'Tenés que iniciar sesión.');
    let sesion;
    try {
        sesion = await consumirRefresh(hashRefresh(refreshToken));
    } catch (err) {
        throw error(503, 'SESIONES_NO_DISPONIBLES', 'No se pudo renovar la sesión en este momento.');
    }
    if (!sesion) throw error(401, 'SESION_VENCIDA', 'La sesión venció. Volvé a ingresar.');

    const usuario = await usuarioRepo.findById(sesion.id_usuario);
    if (!usuario || !usuario.activo) throw error(401, 'SESION_VENCIDA', 'La sesión venció. Volvé a ingresar.');
    const permisos = await usuarioRepo.permisosDeRol(usuario.id_rol);
    return emitirSesion(usuario, permisos);
};

/** Cierra la sesión del refresh dado. Idempotente. */
const logout = async (refreshToken) => {
    if (!refreshToken || typeof refreshToken !== 'string') return;
    try {
        await consumirRefresh(hashRefresh(refreshToken));
    } catch (err) {
        console.warn('[Auth] No se pudo borrar el refresh en el logout:', err.message);
    }
};

/** Cierra todas las sesiones (refresh) de un usuario. */
const cerrarSesionesDeUsuario = async (idUsuario) => {
    try {
        return await revocarRefreshDeUsuario(idUsuario);
    } catch (err) {
        console.warn(`[Auth] No se pudieron cerrar las sesiones del usuario ${idUsuario}:`, err.message);
        return 0;
    }
};

/** Usuario y permisos actuales, leídos de la base. */
const me = async (idUsuario) => {
    const usuario = await usuarioRepo.findById(idUsuario);
    if (!usuario || !usuario.activo) throw error(401, 'NO_AUTENTICADO', 'Tenés que iniciar sesión.');
    return perfil(usuario, await usuarioRepo.permisosDeRol(usuario.id_rol));
};

/**
 * Cambio de la contraseña propia: pide la actual, cierra todas las sesiones
 * y devuelve una sesión nueva para el dispositivo que hizo el cambio.
 */
const cambiarPasswordPropia = async (idUsuario, { actual, nueva }) => {
    if (typeof actual !== 'string' || !actual) throw error(400, 'DATOS_INCOMPLETOS', 'Ingresá tu contraseña actual.');
    const hashActual = await usuarioRepo.findPasswordHash(idUsuario);
    if (!hashActual || !(await bcrypt.compare(actual, hashActual))) {
        throw error(400, 'PASSWORD_ACTUAL_INCORRECTA', 'La contraseña actual no es correcta.');
    }
    if (actual === nueva) throw error(400, 'PASSWORD_IGUAL', 'La contraseña nueva tiene que ser distinta de la actual.');
    await usuarioRepo.actualizarPassword(idUsuario, await hashPassword(nueva));
    await cerrarSesionesDeUsuario(idUsuario);
    const usuario = await usuarioRepo.findById(idUsuario);
    return emitirSesion(usuario, await usuarioRepo.permisosDeRol(usuario.id_rol));
};

module.exports = {
    login,
    refrescar,
    logout,
    me,
    cambiarPasswordPropia,
    cerrarSesionesDeUsuario,
    verificarAccessToken,
    emitirAccessToken,
    hashPassword,
    validarPasswordNueva
};
