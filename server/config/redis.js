const Redis = require('ioredis');
require('dotenv').config();

const redisHost = process.env.REDIS_HOST || 'localhost';
const redisPort = parseInt(process.env.REDIS_PORT || '6379', 10);
const redisPassword = process.env.REDIS_PASSWORD || undefined;

let redisClient = null;

const getRedisClient = () => {
    if (!redisClient) {
        redisClient = new Redis({
            host: redisHost,
            port: redisPort,
            password: redisPassword,
            retryStrategy(times) {
                // Estrategia de reconexión exponencial con tope de 3 segundos
                const delay = Math.min(times * 100, 3000);
                return delay;
            },
            lazyConnect: true,
            maxRetriesPerRequest: 3,
            // Timeout por comando: con Redis caído cada reintento esperaba la resolución DNS
            // y una petición tardaba 15–40 s. Con 1,5 s el respaldo (SQL o 503) responde enseguida.
            commandTimeout: 1500
        });

        redisClient.on('connect', () => {
            console.log(`[Redis] Conectado exitosamente en ${redisHost}:${redisPort}`);
        });

        redisClient.on('error', (err) => {
            console.warn(`[Redis] Advertencia de conexión: ${err.message}`);
        });
    }
    return redisClient;
};

/**
 * Guarda una sesión efímera de grifo para una tarjeta NFC con TTL estricto.
 * @param {string} uid - Identificador hexadecimal de la tarjeta NFC.
 * @param {object} sessionData - Datos de la sesión { id_tarjeta, id_canilla, saldo, id_cliente }.
 * @param {number} ttlSeconds - Tiempo de expiración (por defecto 45 segundos según RN-02).
 */
const setNfcSession = async (uid, sessionData, ttlSeconds = 45) => {
    try {
        const client = getRedisClient();
        if (client.status !== 'ready' && client.status !== 'connecting') {
            await client.connect().catch(() => {});
        }
        const key = `nfc:sesion:${uid}`;
        await client.set(key, JSON.stringify(sessionData), 'EX', ttlSeconds);
        return true;
    } catch (error) {
        console.error(`[Redis] Error al guardar sesión NFC para ${uid}:`, error.message);
        return false;
    }
};

/**
 * Recupera la sesión efímera activa de una tarjeta.
 */
const getNfcSession = async (uid) => {
    try {
        const client = getRedisClient();
        if (client.status !== 'ready' && client.status !== 'connecting') {
            await client.connect().catch(() => {});
        }
        const key = `nfc:sesion:${uid}`;
        const data = await client.get(key);
        return data ? JSON.parse(data) : null;
    } catch (error) {
        console.error(`[Redis] Error al consultar sesión NFC para ${uid}:`, error.message);
        return null;
    }
};

/**
 * Elimina la sesión efímera una vez completado el despacho.
 */
const deleteNfcSession = async (uid) => {
    try {
        const client = getRedisClient();
        if (client.status !== 'ready' && client.status !== 'connecting') {
            await client.connect().catch(() => {});
        }
        const key = `nfc:sesion:${uid}`;
        await client.del(key);
        return true;
    } catch (error) {
        console.error(`[Redis] Error al borrar sesión NFC para ${uid}:`, error.message);
        return false;
    }
};

/**
 * Control de Idempotencia: almacena el resultado de una operación para una clave única.
 */
const setIdempotencyResult = async (idempotencyKey, responseData, ttlSeconds = 300) => {
    try {
        const client = getRedisClient();
        if (client.status !== 'ready' && client.status !== 'connecting') {
            await client.connect().catch(() => {});
        }
        const key = `idempotency:${idempotencyKey}`;
        await client.set(key, JSON.stringify(responseData), 'EX', ttlSeconds);
        return true;
    } catch (error) {
        console.error(`[Redis] Error guardando idempotencia para ${idempotencyKey}:`, error.message);
        return false;
    }
};

const getIdempotencyResult = async (idempotencyKey) => {
    try {
        const client = getRedisClient();
        if (client.status !== 'ready' && client.status !== 'connecting') {
            await client.connect().catch(() => {});
        }
        const key = `idempotency:${idempotencyKey}`;
        const data = await client.get(key);
        return data ? JSON.parse(data) : null;
    } catch (error) {
        console.error(`[Redis] Error consultando idempotencia para ${idempotencyKey}:`, error.message);
        return null;
    }
};

const IDEMPOTENCIA_EN_PROCESO = 'en_proceso';

const getReadyClient = async () => {
    const client = getRedisClient();
    if (client.status !== 'ready' && client.status !== 'connecting') {
        await client.connect().catch(() => {});
    }
    return client;
};

/**
 * Padlet 1: reserva atómica de la Idempotency-Key (SET NX EX). Sólo una solicitud
 * puede pasar de "no existe" a "en_proceso"; las demás ven la marca o el resultado previo.
 * A diferencia de las funciones anteriores, NO traga errores: si Redis falla, el cobro
 * no debe continuar sin control de duplicados (falla cerrada).
 * @returns {Promise<{reservada: boolean, enProceso?: boolean, resultado?: object}>}
 */
const reservarIdempotencia = async (idempotencyKey, ttlSeconds = 30) => {
    const client = await getReadyClient();
    const key = `idempotency:${idempotencyKey}`;
    const reservada = await client.set(key, IDEMPOTENCIA_EN_PROCESO, 'EX', ttlSeconds, 'NX');
    if (reservada === 'OK') return { reservada: true };

    const actual = await client.get(key);
    if (actual === null || actual === IDEMPOTENCIA_EN_PROCESO) return { reservada: false, enProceso: true };
    return { reservada: false, resultado: JSON.parse(actual) };
};

/**
 * Libera la reserva cuando la operación falló antes del commit, para permitir reintentar
 * con la misma clave. Si Redis no responde, la reserva vence sola por TTL.
 */
const liberarIdempotencia = async (idempotencyKey) => {
    try {
        const client = await getReadyClient();
        await client.del(`idempotency:${idempotencyKey}`);
    } catch (error) {
        console.error(`[Redis] Error liberando idempotencia para ${idempotencyKey}:`, error.message);
    }
};

/**
 * Padlet 1: consume la sesión NFC de forma atómica (GETDEL). Dos despachos con la misma
 * sesión no pueden obtenerla ambos. Propaga errores de Redis (falla cerrada).
 */
const consumirNfcSession = async (uid) => {
    const client = await getReadyClient();
    const data = await client.getdel(`nfc:sesion:${uid}`);
    return data ? JSON.parse(data) : null;
};

// ---------------------------------------------------------------------
// Refresh tokens (módulo de seguridad). Se guarda solo el HASH del token,
// nunca el token. Cada usuario tiene además un SET con sus hashes, para poder
// cerrar todas sus sesiones (desactivación, cambio de rol o de contraseña).
// Propagan los errores de Redis: sin Redis no se emiten ni renuevan sesiones.
// ---------------------------------------------------------------------
const claveRefresh = (hash) => `auth:refresh:${hash}`;
const claveSesionesUsuario = (idUsuario) => `auth:usuario:${idUsuario}:refresh`;

const guardarRefresh = async (hash, idUsuario, ttlSeconds) => {
    const client = await getReadyClient();
    await client.multi()
        .set(claveRefresh(hash), JSON.stringify({ id_usuario: idUsuario }), 'EX', ttlSeconds)
        .sadd(claveSesionesUsuario(idUsuario), hash)
        .expire(claveSesionesUsuario(idUsuario), ttlSeconds)
        .exec();
};

/** Consume el refresh de forma atómica (GETDEL): cada token sirve una sola vez. */
const consumirRefresh = async (hash) => {
    const client = await getReadyClient();
    const data = await client.getdel(claveRefresh(hash));
    if (!data) return null;
    const sesion = JSON.parse(data);
    await client.srem(claveSesionesUsuario(sesion.id_usuario), hash);
    return sesion;
};

/** Borra todos los refresh de un usuario. */
const revocarRefreshDeUsuario = async (idUsuario) => {
    const client = await getReadyClient();
    const hashes = await client.smembers(claveSesionesUsuario(idUsuario));
    const multi = client.multi();
    for (const hash of hashes) multi.del(claveRefresh(hash));
    multi.del(claveSesionesUsuario(idUsuario));
    await multi.exec();
    return hashes.length;
};

module.exports = {
    guardarRefresh,
    consumirRefresh,
    revocarRefreshDeUsuario,
    getRedisClient,
    get redisClient() { return getRedisClient(); },
    get client() { return getRedisClient(); },
    setNfcSession,
    getNfcSession,
    deleteNfcSession,
    setIdempotencyResult,
    getIdempotencyResult,
    reservarIdempotencia,
    liberarIdempotencia,
    consumirNfcSession
};
