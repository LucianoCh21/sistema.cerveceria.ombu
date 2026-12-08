const { query } = require('../config/db');

const LARGO = { email: 120, accion: 60, recurso: 200, ip: 45 };
const recortar = (valor, largo) => (valor == null ? null : String(valor).slice(0, largo));

/**
 * Registro en auditoria_acceso (logins y accesos denegados).
 * Nunca hace fallar la operación auditada: si la base no responde, solo deja un aviso en el log.
 * resultado: 'ok' | '401' | '403' (CHECK de la tabla).
 */
const registrarAcceso = async ({ idUsuario = null, emailIntentado = null, accion, recurso = null, ip = null, resultado }) => {
    try {
        await query(`
            INSERT INTO auditoria_acceso (id_usuario, email_intentado, accion, recurso, ip, resultado)
            VALUES ($1, $2, $3, $4, $5, $6)
        `, [
            idUsuario,
            recortar(emailIntentado, LARGO.email),
            recortar(accion, LARGO.accion),
            recortar(recurso, LARGO.recurso),
            recortar(ip, LARGO.ip),
            resultado
        ]);
    } catch (error) {
        console.warn(`[Auditoría] No se pudo registrar ${accion} (${resultado}): ${error.message}`);
    }
};

module.exports = { registrarAcceso };
