const { query } = require('../config/db');

/**
 * Repositorio de usuarios, roles y permisos (tablas de 003_seguridad.sql).
 * Nunca devuelve password_hash salvo en findParaLogin.
 */
const COLUMNAS_PUBLICAS = `
    u.id_usuario, u.nombre, u.email, u.id_rol, r.nombre AS rol, u.id_empleado,
    e.nombre AS empleado_nombre, e.apellido AS empleado_apellido, e.rol AS empleado_rol,
    u.activo, u.bloqueado_hasta, u.ultimo_acceso, u.fecha_alta
`;
const FROM_USUARIO = `
    FROM usuario u
    JOIN rol r ON r.id_rol = u.id_rol
    LEFT JOIN empleado e ON e.id_empleado = u.id_empleado
`;

class UsuarioRepository {
    /** Para el login: incluye password_hash y los datos de bloqueo. Email sin distinguir mayúsculas. */
    async findParaLogin(email) {
        const result = await query(`
            SELECT ${COLUMNAS_PUBLICAS}, u.password_hash, u.intentos_fallidos
            ${FROM_USUARIO}
            WHERE lower(u.email) = lower($1)
        `, [email]);
        return result.rows[0] || null;
    }

    async findById(idUsuario) {
        const result = await query(`SELECT ${COLUMNAS_PUBLICAS} ${FROM_USUARIO} WHERE u.id_usuario = $1`, [idUsuario]);
        return result.rows[0] || null;
    }

    async findPasswordHash(idUsuario) {
        const result = await query('SELECT password_hash FROM usuario WHERE id_usuario = $1', [idUsuario]);
        return result.rows[0] ? result.rows[0].password_hash : null;
    }

    async permisosDeRol(idRol) {
        const result = await query(`
            SELECT p.codigo
            FROM rol_permiso rp
            JOIN permiso p ON p.id_permiso = rp.id_permiso
            WHERE rp.id_rol = $1
            ORDER BY p.codigo
        `, [idRol]);
        return result.rows.map((fila) => fila.codigo);
    }

    /**
     * Suma un intento fallido en una sola sentencia (dos intentos simultáneos no se pisan).
     * Al llegar al máximo bloquea la cuenta y reinicia el contador.
     */
    async registrarIntentoFallido(idUsuario, maxIntentos, minutosBloqueo) {
        const result = await query(`
            UPDATE usuario
            SET intentos_fallidos = CASE WHEN intentos_fallidos + 1 >= $2 THEN 0 ELSE intentos_fallidos + 1 END,
                bloqueado_hasta   = CASE WHEN intentos_fallidos + 1 >= $2
                                         THEN now() + make_interval(mins => $3)
                                         ELSE bloqueado_hasta END
            WHERE id_usuario = $1
            RETURNING intentos_fallidos, bloqueado_hasta
        `, [idUsuario, maxIntentos, minutosBloqueo]);
        return result.rows[0] || null;
    }

    async registrarLoginExitoso(idUsuario) {
        await query(`
            UPDATE usuario
            SET intentos_fallidos = 0, bloqueado_hasta = NULL, ultimo_acceso = now()
            WHERE id_usuario = $1
        `, [idUsuario]);
    }

    async listar() {
        const result = await query(`SELECT ${COLUMNAS_PUBLICAS} ${FROM_USUARIO} ORDER BY u.id_usuario`);
        return result.rows;
    }

    async crear({ nombre, email, passwordHash, idRol, idEmpleado }) {
        const result = await query(`
            INSERT INTO usuario (nombre, email, password_hash, id_rol, id_empleado)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id_usuario
        `, [nombre, email, passwordHash, idRol, idEmpleado]);
        return this.findById(result.rows[0].id_usuario);
    }

    /** Cambia rol y/o estado. Los campos undefined no se tocan. */
    async actualizar(idUsuario, { idRol, activo }) {
        const result = await query(`
            UPDATE usuario
            SET id_rol = COALESCE($2, id_rol),
                activo = COALESCE($3, activo)
            WHERE id_usuario = $1
        `, [idUsuario, idRol ?? null, activo ?? null]);
        return result.rowCount;
    }

    /** Nueva contraseña: además desbloquea la cuenta. */
    async actualizarPassword(idUsuario, passwordHash) {
        const result = await query(`
            UPDATE usuario
            SET password_hash = $2, intentos_fallidos = 0, bloqueado_hasta = NULL
            WHERE id_usuario = $1
        `, [idUsuario, passwordHash]);
        return result.rowCount;
    }

    async listarRoles() {
        const result = await query(`
            SELECT r.id_rol, r.nombre, r.descripcion,
                   COALESCE(array_agg(p.codigo ORDER BY p.codigo) FILTER (WHERE p.codigo IS NOT NULL), '{}') AS permisos
            FROM rol r
            LEFT JOIN rol_permiso rp ON rp.id_rol = r.id_rol
            LEFT JOIN permiso p ON p.id_permiso = rp.id_permiso
            GROUP BY r.id_rol
            ORDER BY r.id_rol
        `);
        return result.rows;
    }

    async findRolPorNombre(nombre) {
        const result = await query('SELECT id_rol, nombre FROM rol WHERE lower(nombre) = lower($1)', [nombre]);
        return result.rows[0] || null;
    }

    async findEmpleado(idEmpleado) {
        const result = await query('SELECT id_empleado, nombre, apellido, rol FROM empleado WHERE id_empleado = $1', [idEmpleado]);
        return result.rows[0] || null;
    }
}

module.exports = new UsuarioRepository();
