// Integración contra PostgreSQL real (etapa 2): despacho, saldo insuficiente y concurrencia.
// Usa el Postgres de docker compose (servicio "postgres", 127.0.0.1:POSTGRES_PORT).
// Crea su propia base (ombu_test), le corre las migraciones de db/postgres/ y la borra al final.
// Si Postgres no responde en 2 s, los tests se saltean.
// Redis se reemplaza por un doble en memoria: lo que se prueba acá es la base.
//
// Correr: npm run test:integracion
// Variable opcional: TEST_PG_ADMIN_URL (conexión a la base "postgres" con permiso de CREATE DATABASE).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Client } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const BASE_TEST = 'ombu_test';

const urlAdmin = () => {
    if (process.env.TEST_PG_ADMIN_URL) return process.env.TEST_PG_ADMIN_URL;
    const usuario = encodeURIComponent(process.env.POSTGRES_USER || 'ombu');
    const clave = encodeURIComponent(process.env.POSTGRES_PASSWORD || '');
    const puerto = process.env.POSTGRES_PORT || '15432';
    return `postgresql://${usuario}:${clave}@127.0.0.1:${puerto}/postgres`;
};
const urlBase = (base) => {
    const url = new URL(urlAdmin());
    url.pathname = `/${base}`;
    return url.toString();
};

// La API tiene que apuntar a la base de prueba ANTES de cargar config/db.
process.env.DATABASE_URL = urlBase(BASE_TEST);
process.env.DATABASE_SSL = 'false';

// ---- Doble de Redis (sesiones NFC + idempotencia + caché) ----
const redis = new Map();
const install = (modulo, exports) => {
    const id = require.resolve(modulo);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
install('../config/redis', {
    reservarIdempotencia: async (key) => {
        const k = `idempotency:${key}`;
        if (!redis.has(k)) { redis.set(k, 'en_proceso'); return { reservada: true }; }
        const v = redis.get(k);
        return v === 'en_proceso' ? { reservada: false, enProceso: true } : { reservada: false, resultado: JSON.parse(v) };
    },
    liberarIdempotencia: async (key) => { redis.delete(`idempotency:${key}`); },
    setIdempotencyResult: async (key, data) => { redis.set(`idempotency:${key}`, JSON.stringify(data)); return true; },
    getNfcSession: async (uid) => (redis.has(`nfc:${uid}`) ? JSON.parse(redis.get(`nfc:${uid}`)) : null),
    consumirNfcSession: async (uid) => {
        const v = redis.get(`nfc:${uid}`);
        redis.delete(`nfc:${uid}`);
        return v ? JSON.parse(v) : null;
    },
    setNfcSession: async () => true,
    getRedisClient: () => ({ del: async () => 1 })
});

let disponible = false;
let db;            // config/db (pool de la API, apuntando a ombu_test)
let sqlTest;       // cliente directo a ombu_test (numeric llega como Number: el parser de config/db es global)
let despachoController;
let barrilController;

const abrirSesion = (uid, idCanilla) => redis.set(`nfc:${uid}`, JSON.stringify({ id_canilla: idCanilla, cliente_nombre: 'Test' }));

const fakeRes = () => {
    const res = { statusCode: null, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    res.send = () => res;
    return res;
};

let numeroClave = 0;
const despachar = async ({ uid, idCanilla, idFormato = 1 }) => {
    const res = fakeRes();
    await despachoController.crearDespacho({
        headers: { 'idempotency-key': `it-${process.pid}-${++numeroClave}` },
        body: { id_tarjeta: uid, id_canilla: idCanilla, id_formato: idFormato }
    }, res);
    return res;
};

const conectar = async (idBarril, idCanilla) => {
    const res = fakeRes();
    await barrilController.conectarBarril({ body: { id_barril: idBarril, id_canilla: idCanilla, id_empleado_conexion: 1 } }, res);
    return res;
};

const uno = async (texto, params) => (await sqlTest.query(texto, params)).rows[0];
const contar = async (tabla) => Number((await uno(`SELECT count(*) AS n FROM ${tabla}`)).n);

/** Bloquea filas desde otra sesión, larga las operaciones y suelta el bloqueo: garantiza que compitan. */
const competirTrasBloqueo = async (sqlBloqueo, params, operaciones) => {
    const bloqueador = new Client({ connectionString: urlBase(BASE_TEST) });
    await bloqueador.connect();
    try {
        await bloqueador.query('BEGIN');
        await bloqueador.query(sqlBloqueo, params);
        const pendientes = operaciones.map((op) => op());
        await new Promise((r) => setTimeout(r, 300)); // las dos quedan esperando el bloqueo
        await bloqueador.query('COMMIT');
        return await Promise.all(pendientes);
    } finally {
        await bloqueador.end();
    }
};

describe('Integración PostgreSQL (etapa 2)', () => {
    before(async () => {
        const admin = new Client({ connectionString: urlAdmin(), connectionTimeoutMillis: 2000 });
        try {
            await admin.connect();
        } catch (err) {
            console.log(`# Postgres no disponible (${err.message}): se saltean los tests de integración`);
            return;
        }
        try {
            await admin.query(`DROP DATABASE IF EXISTS ${BASE_TEST} WITH (FORCE)`);
            await admin.query(`CREATE DATABASE ${BASE_TEST}`);
        } finally {
            await admin.end();
        }

        sqlTest = new Client({ connectionString: urlBase(BASE_TEST) });
        await sqlTest.connect();
        const { aplicarMigraciones } = require('../db/migraciones');
        await aplicarMigraciones(sqlTest);

        db = require('../config/db');
        despachoController = require('../controllers/despachoController');
        barrilController = require('../controllers/barrilController');
        disponible = true;
    });

    after(async () => {
        if (!disponible) return;
        await db.pool.end();
        await sqlTest.end();
        const admin = new Client({ connectionString: urlAdmin() });
        await admin.connect();
        await admin.query(`DROP DATABASE IF EXISTS ${BASE_TEST} WITH (FORCE)`);
        await admin.end();
    });

    it('despacho OK: baja el saldo y los litros, registra despacho, movimiento Despacho y outbox', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: canilla 1 (barril 1, Caravana IPA, 49,50 L), tarjeta A1B2C3D4E5 con $6500
        const outboxAntes = await contar('eventooutbox');
        abrirSesion('A1B2C3D4E5', 1);
        // Act: Media Pinta (250 ml, $1950)
        const res = await despachar({ uid: 'A1B2C3D4E5', idCanilla: 1, idFormato: 1 });
        // Assert: respuesta igual que con SQL Server
        assert.equal(res.statusCode, 201, JSON.stringify(res.body));
        assert.equal(typeof res.body.id_despacho, 'string'); // BIGINT, como con mssql
        assert.equal(res.body.saldo_restante, 4550);
        assert.equal(res.body.importe, 1950);
        assert.equal(res.body.mililitros_servidos, 250);
        assert.ok(res.body.fecha_hora instanceof Date);

        const tarjeta = await uno("SELECT saldo_actual FROM tarjetanfc WHERE id_tarjeta = 'A1B2C3D4E5'");
        assert.equal(tarjeta.saldo_actual, 4550);
        const barril = await uno('SELECT litros_restantes, estado FROM barril WHERE id_barril = 1');
        assert.equal(barril.litros_restantes, 49.25);
        assert.equal(barril.estado, 'Conectado');

        const despacho = await uno('SELECT id_tarjeta, id_canilla, id_barril, mililitros_servidos, precio_cobrado, estado FROM despacho WHERE id_despacho = $1', [res.body.id_despacho]);
        assert.deepEqual(despacho, { id_tarjeta: 'A1B2C3D4E5', id_canilla: 1, id_barril: 1, mililitros_servidos: 250, precio_cobrado: 1950, estado: 'Exitoso' });

        const mov = await uno('SELECT tipo_movimiento, id_barril, id_canilla, litros_antes, litros_despues, delta_litros FROM movimientostockbarril WHERE id_despacho = $1', [res.body.id_despacho]);
        assert.deepEqual(mov, { tipo_movimiento: 'Despacho', id_barril: 1, id_canilla: 1, litros_antes: 49.5, litros_despues: 49.25, delta_litros: -0.25 });

        assert.equal(await contar('eventooutbox'), outboxAntes + 1);
        const evento = await uno('SELECT tipo, payload FROM eventooutbox ORDER BY id_evento DESC LIMIT 1');
        assert.equal(evento.tipo, 'DespachoRealizado');
        assert.equal(JSON.parse(evento.payload).data.idDespacho, res.body.id_despacho);
    });

    it('saldo insuficiente: 402 y no cambia nada (saldo, litros, despachos, movimientos, outbox)', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: tarjeta F6G7H8I9J0 con $100; canilla 2 (Media Pinta a $2200)
        await sqlTest.query("UPDATE tarjetanfc SET saldo_actual = 100 WHERE id_tarjeta = 'F6G7H8I9J0'");
        const antes = {
            litros: (await uno('SELECT litros_restantes FROM barril WHERE id_barril = 2')).litros_restantes,
            despachos: await contar('despacho'),
            movimientos: await contar('movimientostockbarril'),
            outbox: await contar('eventooutbox')
        };
        abrirSesion('F6G7H8I9J0', 2);
        // Act
        const res = await despachar({ uid: 'F6G7H8I9J0', idCanilla: 2, idFormato: 1 });
        // Assert
        assert.equal(res.statusCode, 402);
        assert.equal(res.body.codigo, 'INSUFFICIENT_FUNDS');
        assert.equal((await uno("SELECT saldo_actual FROM tarjetanfc WHERE id_tarjeta = 'F6G7H8I9J0'")).saldo_actual, 100);
        assert.equal((await uno('SELECT litros_restantes FROM barril WHERE id_barril = 2')).litros_restantes, antes.litros);
        assert.equal(await contar('despacho'), antes.despachos);
        assert.equal(await contar('movimientostockbarril'), antes.movimientos);
        assert.equal(await contar('eventooutbox'), antes.outbox);
    });

    it('dos despachos en paralelo por los últimos 0,25 L: uno 201 y otro 409, sin sobreventa', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: barril 3 (canilla 3) con 0,25 L; dos tarjetas con saldo y sesión en la canilla 3
        await sqlTest.query('UPDATE barril SET litros_restantes = 0.25 WHERE id_barril = 3');
        await sqlTest.query("UPDATE tarjetanfc SET saldo_actual = 5000 WHERE id_tarjeta IN ('A1B2C3D4E5', 'F6G7H8I9J0')");
        const despachosAntes = Number((await uno('SELECT count(*) AS n FROM despacho WHERE id_barril = 3')).n);
        abrirSesion('A1B2C3D4E5', 3);
        abrirSesion('F6G7H8I9J0', 3);
        // Act: otra sesión retiene el barril 3 para que los dos despachos lleguen juntos al FOR UPDATE
        const respuestas = await competirTrasBloqueo('SELECT 1 FROM barril WHERE id_barril = $1 FOR UPDATE', [3], [
            () => despachar({ uid: 'A1B2C3D4E5', idCanilla: 3, idFormato: 1 }),
            () => despachar({ uid: 'F6G7H8I9J0', idCanilla: 3, idFormato: 1 })
        ]);
        // Assert
        const codigos = respuestas.map((r) => r.statusCode).sort();
        assert.deepEqual(codigos, [201, 409], JSON.stringify(respuestas.map((r) => r.body)));
        const rechazo = respuestas.find((r) => r.statusCode === 409);
        assert.ok(['INSUFFICIENT_STOCK', 'NO_ACTIVE_BARREL'].includes(rechazo.body.codigo), rechazo.body.codigo);

        const barril = await uno('SELECT litros_restantes, estado FROM barril WHERE id_barril = 3');
        assert.equal(barril.litros_restantes, 0);
        assert.equal(barril.estado, 'Agotado');
        assert.equal(Number((await uno('SELECT count(*) AS n FROM despacho WHERE id_barril = 3')).n), despachosAntes + 1);
        // Se cobró una sola vez ($1750 de la Media Pinta de cerveza 3)
        const total = await uno("SELECT sum(saldo_actual) AS s FROM tarjetanfc WHERE id_tarjeta IN ('A1B2C3D4E5', 'F6G7H8I9J0')");
        assert.equal(total.s, 8250);
    });

    it('dos conexiones en paralelo a la misma canilla: una 200 y otra 409, un solo barril conectado', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: canilla 8 libre; barriles 8 y 11 en depósito
        // Act: otra sesión retiene la canilla 8 para que las dos conexiones compitan
        const respuestas = await competirTrasBloqueo('SELECT 1 FROM canilla WHERE id_canilla = $1 FOR UPDATE', [8], [
            () => conectar(8, 8),
            () => conectar(11, 8)
        ]);
        // Assert
        assert.deepEqual(respuestas.map((r) => r.statusCode).sort(), [200, 409], JSON.stringify(respuestas.map((r) => r.body)));
        const conectados = await sqlTest.query("SELECT id_barril FROM barril WHERE id_canilla = 8 AND estado = 'Conectado'");
        assert.equal(conectados.rows.length, 1);
        // El movimiento de conexión quedó registrado por el trigger
        const mov = await uno("SELECT count(*) AS n FROM movimientostockbarril WHERE tipo_movimiento = 'Conexion' AND id_canilla = 8");
        assert.equal(Number(mov.n), 1);
    });

    it('retirar un barril que nunca se conectó (En depósito) responde 204', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: barril 9 en depósito (sin fecha_conexion); el CHECK de estado exige no inventar fecha_desconexion
        const res = fakeRes();
        // Act
        await barrilController.retirarBarril({ params: { id: 9 } }, res);
        // Assert
        assert.equal(res.statusCode, 204);
        const b = await uno('SELECT estado, fecha_conexion, fecha_desconexion FROM barril WHERE id_barril = 9');
        assert.deepEqual(b, { estado: 'Retirado', fecha_conexion: null, fecha_desconexion: null });
    });
});
