/**
 * Configuración del módulo de seguridad. Los secretos se leen SOLO de variables de entorno:
 * no hay valores por defecto en el código. Si faltan, la API no arranca (ver index.js).
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const LARGO_MINIMO_SECRETO = 32;

const SECRETOS = {
    JWT_SECRET: 'firma de los JWT de acceso',
    COMPROBANTE_SECRET: 'firma de los enlaces de comprobante'
};

const ACCESS_TOKEN_TTL_SEG = 15 * 60;          // JWT de acceso: 15 min
const REFRESH_TOKEN_TTL_SEG = 8 * 60 * 60;     // refresh: 8 h (un turno)
const COMPROBANTE_TTL_SEG = 15 * 60;           // enlace firmado del comprobante: 15 min
const MAX_INTENTOS_LOGIN = 5;                  // intentos fallidos antes del bloqueo
const BLOQUEO_LOGIN_MIN = 15;                  // minutos de bloqueo
const LOGIN_RATE_LIMIT = { ventanaMs: 60 * 1000, maximo: 10 }; // por IP
const LARGO_MINIMO_PASSWORD = 8;
const BCRYPT_COSTO = 12;

/** Lista de problemas de configuración (vacía si está todo bien). */
const problemasDeConfiguracion = () => {
    const problemas = [];
    for (const [nombre, uso] of Object.entries(SECRETOS)) {
        const valor = process.env[nombre];
        if (!valor) problemas.push(`Falta ${nombre} (${uso}).`);
        else if (valor.length < LARGO_MINIMO_SECRETO) problemas.push(`${nombre} debe tener al menos ${LARGO_MINIMO_SECRETO} caracteres.`);
    }
    if (process.env.JWT_SECRET && process.env.JWT_SECRET === process.env.COMPROBANTE_SECRET) {
        problemas.push('JWT_SECRET y COMPROBANTE_SECRET deben ser distintos.');
    }
    return problemas;
};

/** Lanza un error si la configuración de seguridad no es válida. */
const validarConfiguracionSeguridad = () => {
    const problemas = problemasDeConfiguracion();
    if (problemas.length > 0) {
        const error = new Error(`Configuración de seguridad inválida:\n - ${problemas.join('\n - ')}`);
        error.codigo = 'CONFIG_SEGURIDAD';
        throw error;
    }
};

const leerSecreto = (nombre) => {
    const valor = process.env[nombre];
    if (!valor || valor.length < LARGO_MINIMO_SECRETO) {
        throw new Error(`${nombre} no está configurado (mínimo ${LARGO_MINIMO_SECRETO} caracteres).`);
    }
    return valor;
};

/** Orígenes permitidos para CORS: CLIENT_ORIGIN separado por comas. Sin valor, ninguno. */
const origenesPermitidos = () =>
    (process.env.CLIENT_ORIGIN || '')
        .split(',')
        .map((o) => o.trim().replace(/\/$/, ''))
        .filter(Boolean);

module.exports = {
    validarConfiguracionSeguridad,
    problemasDeConfiguracion,
    getJwtSecret: () => leerSecreto('JWT_SECRET'),
    getComprobanteSecret: () => leerSecreto('COMPROBANTE_SECRET'),
    origenesPermitidos,
    ACCESS_TOKEN_TTL_SEG,
    REFRESH_TOKEN_TTL_SEG,
    COMPROBANTE_TTL_SEG,
    MAX_INTENTOS_LOGIN,
    BLOQUEO_LOGIN_MIN,
    LOGIN_RATE_LIMIT,
    LARGO_MINIMO_PASSWORD,
    BCRYPT_COSTO
};
