// Integración contra PostgreSQL real (etapa 4): módulo de stock.
// Usa el Postgres de docker compose (servicio "postgres", 127.0.0.1:POSTGRES_PORT).
// Crea su propia base (ombu_test_stock), le corre las migraciones de db/postgres/ y la borra al final.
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

const BASE_TEST = 'ombu_test_stock';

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
process.env.JWT_SECRET = 'jwt-integracion-0123456789-0123456789-abc';
process.env.COMPROBANTE_SECRET = 'comprobante-integracion-0123456789-012345';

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
    getRedisClient: () => ({ del: async () => 1 }),
    guardarRefresh: async (hash, idUsuario) => { redis.set(`auth:refresh:${hash}`, idUsuario); },
    consumirRefresh: async (hash) => {
        const id = redis.get(`auth:refresh:${hash}`);
        redis.delete(`auth:refresh:${hash}`);
        return id === undefined ? null : { id_usuario: id };
    },
    revocarRefreshDeUsuario: async () => 0
});

let disponible = false;
let db;            // config/db (pool de la API, apuntando a ombu_test)
let sqlTest;       // cliente directo a ombu_test (numeric llega como Number: el parser de config/db es global)
let despachoController;
let barrilController;
let stockService;
let usuarioStock;   // usuario Encargado de prueba (empleado 1) para las operaciones de stock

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
        body: { id_tarjeta: uid, id_canilla: idCanilla, id_formato: idFormato },
        usuario: usuarioStock
    }, res);
    return res;
};

const conectar = async (idBarril, idCanilla) => {
    const res = fakeRes();
    // El empleado sale del usuario logueado (JWT): empleado 1, Encargado.
    await barrilController.conectarBarril({ body: { id_barril: idBarril, id_canilla: idCanilla }, usuario: usuarioStock }, res);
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


const movimientosDe = async (idBarril) => (await sqlTest.query(
    'SELECT tipo_movimiento, litros_antes, litros_despues, delta_litros, id_canilla, id_empleado, id_usuario, estado_anterior, estado_nuevo FROM movimientostockbarril WHERE id_barril = $1 ORDER BY id_movimiento',
    [idBarril])).rows;

describe('Integración PostgreSQL · módulo de stock (etapa 4)', () => {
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

        // Usuario Encargado (empleado 1) para operar; hash de relleno: nunca hace login.
        const u = await sqlTest.query(`
            INSERT INTO usuario (nombre, email, password_hash, id_rol, id_empleado)
            SELECT 'Stock Test', 'stock@test.ombu', repeat('x', 60), id_rol, 1 FROM rol WHERE nombre = 'Encargado'
            RETURNING id_usuario`);
        usuarioStock = { id: u.rows[0].id_usuario, id_empleado: 1 };

        db = require('../config/db');
        despachoController = require('../controllers/despachoController');
        barrilController = require('../controllers/barrilController');
        stockService = require('../services/stockService');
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

    let recibidos = [];

    it('recepción ok: cabecera, barriles En depósito, detalle y movimiento Recepcion con usuario y empleado', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: proveedor 3 (Honey y Red Honey)
        const antes = (await uno("SELECT litros_en_deposito FROM vw_stock_cervezas WHERE id_cerveza = 6")).litros_en_deposito;
        // Act
        const r = await stockService.registrarRecepcion(usuarioStock, {
            id_proveedor: 3, numero_remito: 'IT-E4-001',
            barriles: [{ id_cerveza: 6, litros: 30, lote: 'L-HON' }, { id_cerveza: 7, litros: '20.5' }]
        });
        recibidos = r.barriles.map((b) => b.id_barril);
        // Assert
        assert.equal(r.barriles.length, 2);
        const cab = await uno('SELECT id_proveedor, id_empleado, numero_remito FROM recepcionbarriles WHERE id_recepcion = $1', [r.id_recepcion]);
        assert.deepEqual(cab, { id_proveedor: 3, id_empleado: 1, numero_remito: 'IT-E4-001' });
        const b = await uno('SELECT estado, litros_totales, litros_restantes, id_canilla FROM barril WHERE id_barril = $1', [recibidos[1]]);
        assert.deepEqual(b, { estado: 'En depósito', litros_totales: 20.5, litros_restantes: 20.5, id_canilla: null });
        const movs = await movimientosDe(recibidos[0]);
        assert.equal(movs.length, 1);
        assert.equal(movs[0].tipo_movimiento, 'Recepcion');
        assert.equal(movs[0].id_usuario, usuarioStock.id);
        assert.equal(movs[0].id_empleado, 1);
        const despues = (await uno("SELECT litros_en_deposito FROM vw_stock_cervezas WHERE id_cerveza = 6")).litros_en_deposito;
        assert.equal(despues, antes + 30);
    });

    it('remito repetido del mismo proveedor → 409 y no queda ningún barril nuevo', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        const barriles = await contar('barril');
        await assert.rejects(stockService.registrarRecepcion(usuarioStock, {
            id_proveedor: 3, numero_remito: 'IT-E4-001', barriles: [{ id_cerveza: 6, litros: 30 }]
        }), { status: 409, codigo: 'REMITO_DUPLICADO' });
        assert.equal(await contar('barril'), barriles);
    });

    it('recepción con una cerveza de otro proveedor → 400 (trigger OM101) y rollback completo', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        const barriles = await contar('barril');
        const recepciones = await contar('recepcionbarriles');
        await assert.rejects(stockService.registrarRecepcion(usuarioStock, {
            id_proveedor: 3, numero_remito: 'IT-E4-002', barriles: [{ id_cerveza: 6, litros: 30 }, { id_cerveza: 1, litros: 50 }]
        }), { status: 400, codigo: 'RECEPCION_INVALIDA' });
        assert.equal(await contar('barril'), barriles);
        assert.equal(await contar('recepcionbarriles'), recepciones);
    });

    it('cambio de barril ok: el anterior (de la semilla) vuelve a En depósito con sus litros y se puede reconectar', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: canilla 6 tiene el barril 6 (Honey, semilla, 50 L, sin recepción)
        // Act 1: conectar el Honey recibido en la canilla 6
        const c = await stockService.cambiarBarril(usuarioStock, '6', { id_barril: recibidos[0], motivo: 'Barril nuevo' });
        // Assert 1
        assert.equal(c.id_barril_anterior, 6);
        assert.equal(c.estado_barril, 'Conectado');
        const anterior = await uno('SELECT estado, litros_restantes, id_canilla, fecha_conexion FROM barril WHERE id_barril = 6');
        assert.deepEqual(anterior, { estado: 'En depósito', litros_restantes: 50, id_canilla: null, fecha_conexion: null });
        const movs = await movimientosDe(6);
        const desconexion = movs.at(-1);
        assert.equal(desconexion.tipo_movimiento, 'Desconexion');
        assert.equal(desconexion.id_canilla, 6);
        assert.equal(desconexion.id_usuario, usuarioStock.id);
        assert.equal(desconexion.estado_nuevo, 'En depósito');
        // Act 2: el barril de la semilla vuelve a la canilla 6 (antes: OM127, sin recepción)
        const otra = await stockService.cambiarBarril(usuarioStock, 6, { id_barril: 6, motivo: 'Vuelve el de la semilla' });
        assert.equal(otra.id_barril_nuevo, 6);
        assert.equal((await uno('SELECT estado FROM barril WHERE id_barril = $1', [recibidos[0]])).estado, 'En depósito');
        const conexion = (await movimientosDe(6)).at(-1);
        assert.equal(conexion.tipo_movimiento, 'Conexion');
        assert.equal(conexion.litros_despues, 50);
    });

    it('cambio a un barril Vacío o Retirado → 409 y la canilla no cambia', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Barril 10: Vacío; barril 12: Retirado (semilla)
        for (const id of [10, 12]) {
            await assert.rejects(stockService.cambiarBarril(usuarioStock, 4, { id_barril: id, motivo: 'x' }), { status: 409, codigo: 'BARRIL_NO_DISPONIBLE' });
        }
        await assert.rejects(stockService.cambiarBarril(usuarioStock, 4, { id_barril: 4, motivo: 'x' }), { status: 409, codigo: 'BARRIL_YA_CONECTADO' });
        await assert.rejects(stockService.cambiarBarril(usuarioStock, 999, { id_barril: 8, motivo: 'x' }), { status: 404 });
        assert.equal((await uno("SELECT id_barril FROM barril WHERE id_canilla = 4 AND estado = 'Conectado'")).id_barril, 4);
    });

    it('ajuste: de un barril conectado → 409; de uno en depósito → registra Ajuste con motivo', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        await assert.rejects(stockService.ajustarBarril(usuarioStock, 4, { litros: 10, motivo: 'Medición' }), { status: 409, codigo: 'BARRIL_CONECTADO' });
        await assert.rejects(stockService.ajustarBarril(usuarioStock, recibidos[1], { litros: 99, motivo: 'Medición' }), { status: 400, codigo: 'LITROS_FUERA_DE_RANGO' });
        const a = await stockService.ajustarBarril(usuarioStock, recibidos[1], { litros: 19, motivo: 'Medición con varilla' });
        assert.equal(a.litros_despues, 19);
        const m = (await movimientosDe(recibidos[1])).at(-1);
        assert.deepEqual([m.tipo_movimiento, m.delta_litros, m.id_usuario], ['Ajuste', -1.5, usuarioStock.id]);
    });

    it('desconectar sin reemplazo: vuelve a depósito, la canilla queda Sin Stock y después se conecta otro', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        const d = await stockService.desconectarBarril(usuarioStock, 7, { motivo: 'Limpieza de línea' });
        assert.equal(d.estado_nuevo, 'En depósito');
        assert.equal((await uno('SELECT estado FROM canilla WHERE id_canilla = 7')).estado, 'Sin Stock');
        await assert.rejects(stockService.desconectarBarril(usuarioStock, 7, { motivo: 'otra vez' }), { status: 409, codigo: 'BARRIL_NO_CONECTADO' });
        // Conectar en canilla libre (Sin Stock): vuelve a Activa
        await stockService.conectarBarril(usuarioStock, { id_canilla: 7, id_barril: recibidos[1] });
        assert.equal((await uno('SELECT estado FROM canilla WHERE id_canilla = 7')).estado, 'Activa');
        await assert.rejects(stockService.conectarBarril(usuarioStock, { id_canilla: 7, id_barril: 7 }), { status: 409, codigo: 'CANILLA_OCUPADA' });
    });

    it('retiro: conectado → 409; en depósito con litros → Retirado y movimiento Retiro', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        await assert.rejects(stockService.retirarBarril(usuarioStock, 4, { motivo: 'Baja' }), { status: 409, codigo: 'BARRIL_CONECTADO' });
        const r = await stockService.retirarBarril(usuarioStock, 7, { motivo: 'Cambio de variedad' });
        assert.equal(r.estado_nuevo, 'Retirado');
        const b = await uno('SELECT estado, litros_restantes FROM barril WHERE id_barril = 7');
        assert.deepEqual(b, { estado: 'Retirado', litros_restantes: 50 });
        assert.equal((await movimientosDe(7)).at(-1).tipo_movimiento, 'Retiro');
        await assert.rejects(stockService.retirarBarril(usuarioStock, 7, { motivo: 'Baja' }), { status: 409, codigo: 'ESTADO_NO_PERMITIDO' });
        // Retirado no se puede volver a conectar
        await assert.rejects(stockService.cambiarBarril(usuarioStock, 5, { id_barril: 7, motivo: 'x' }), { status: 409, codigo: 'BARRIL_NO_DISPONIBLE' });
    });

    it('historial con filtros por barril, tipo, cerveza y fechas, paginado', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        const porBarril = await stockService.movimientos({ id_barril: '6' });
        assert.deepEqual(porBarril.movimientos.map((m) => m.tipo_movimiento).reverse(), ['SaldoInicial', 'Desconexion', 'Conexion']);
        assert.equal(porBarril.movimientos[0].usuario, 'stock@test.ombu');
        const conexiones = await stockService.movimientos({ tipo: 'Conexion', id_cerveza: '6' });
        assert.ok(conexiones.movimientos.length >= 2);
        assert.ok(conexiones.movimientos.every((m) => m.tipo_movimiento === 'Conexion' && m.id_cerveza === 6));
        const hoy = new Date().toISOString().slice(0, 10);
        const pagina = await stockService.movimientos({ desde: '2000-01-01', hasta: hoy, por_pagina: '2', pagina: '2' });
        assert.equal(pagina.movimientos.length, 2);
        assert.equal(pagina.paginas, Math.ceil(pagina.total / 2));
        const futuro = await stockService.movimientos({ desde: '2999-01-01' });
        assert.equal(futuro.total, 0);
    });

    it('concurrencia: cambio de barril mientras se despacha en la misma canilla → sin litros perdidos ni duplicados', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: canilla 2 con el barril 2 (50 L); barril 8 en depósito; tarjeta con saldo
        await sqlTest.query("UPDATE tarjetanfc SET saldo_actual = 20000 WHERE id_tarjeta = 'A1B2C3D4E5'");
        const litrosAntes = Number((await uno('SELECT sum(litros_restantes) AS l FROM barril WHERE id_barril IN (2, 8)')).l);
        const saldoAntes = (await uno("SELECT saldo_actual FROM tarjetanfc WHERE id_tarjeta = 'A1B2C3D4E5'")).saldo_actual;
        const despachosAntes = await contar('despacho');
        abrirSesion('A1B2C3D4E5', 2);
        // Act: otra sesión retiene el barril 2; el despacho y el cambio quedan esperando y compiten
        const [desp, cambio] = await competirTrasBloqueo('SELECT 1 FROM barril WHERE id_barril = $1 FOR UPDATE', [2], [
            () => despachar({ uid: 'A1B2C3D4E5', idCanilla: 2, idFormato: 1 }),
            () => stockService.cambiarBarril(usuarioStock, 2, { id_barril: 8, motivo: 'Cambio en hora pico' }).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }))
        ]);
        // Assert: el cambio siempre sale bien
        assert.ok(cambio.ok, cambio.e && cambio.e.message);
        assert.equal((await uno("SELECT id_barril FROM barril WHERE id_canilla = 2 AND estado = 'Conectado'")).id_barril, 8);
        const servidos = desp.statusCode === 201 ? desp.body.mililitros_servidos / 1000 : 0;
        // El despacho se registró una vez (201) o se rechazó sin cobrar (409, sin barril conectado en ese instante)
        if (desp.statusCode === 201) {
            assert.equal(await contar('despacho'), despachosAntes + 1);
            const d = await uno('SELECT id_barril FROM despacho WHERE id_despacho = $1', [desp.body.id_despacho]);
            assert.ok([2, 8].includes(d.id_barril));
            assert.equal((await uno("SELECT saldo_actual FROM tarjetanfc WHERE id_tarjeta = 'A1B2C3D4E5'")).saldo_actual, saldoAntes - desp.body.importe);
            const movDespacho = await sqlTest.query('SELECT id_usuario FROM movimientostockbarril WHERE id_despacho = $1', [desp.body.id_despacho]);
            assert.equal(movDespacho.rows.length, 1);
            assert.equal(movDespacho.rows[0].id_usuario, usuarioStock.id);
        } else {
            assert.equal(desp.statusCode, 409, JSON.stringify(desp.body));
            assert.equal(await contar('despacho'), despachosAntes);
            assert.equal((await uno("SELECT saldo_actual FROM tarjetanfc WHERE id_tarjeta = 'A1B2C3D4E5'")).saldo_actual, saldoAntes);
        }
        // Litros: lo que había menos lo servido, ni más ni menos
        const litrosDespues = Number((await uno('SELECT sum(litros_restantes) AS l FROM barril WHERE id_barril IN (2, 8)')).l);
        assert.equal(Number((litrosAntes - servidos).toFixed(2)), Number(litrosDespues.toFixed(2)));
        // Cada barril cierra con su historial: litros actuales = suma de deltas de sus movimientos
        for (const id of [2, 8]) {
            const r = await uno('SELECT b.litros_restantes AS actual, (SELECT sum(delta_litros) FROM movimientostockbarril m WHERE m.id_barril = b.id_barril) AS suma FROM barril b WHERE b.id_barril = $1', [id]);
            assert.equal(Number(r.suma), r.actual, `barril ${id}`);
        }
    });

    it('concurrencia: despacho mientras se cambia el barril (el cambio toma la canilla primero)', async (t) => {
        if (!disponible) return t.skip('Postgres no disponible');
        // Arrange: canilla 3 (barril 3); barril 2 en depósito con litros; otra sesión retiene la canilla
        await sqlTest.query("UPDATE tarjetanfc SET saldo_actual = 20000 WHERE id_tarjeta = 'F6G7H8I9J0'");
        const litrosAntes = Number((await uno('SELECT sum(litros_restantes) AS l FROM barril WHERE id_barril IN (2, 3)')).l);
        abrirSesion('F6G7H8I9J0', 3);
        const [cambio, desp] = await competirTrasBloqueo('SELECT 1 FROM canilla WHERE id_canilla = $1 FOR UPDATE', [3], [
            () => stockService.cambiarBarril(usuarioStock, 3, { id_barril: 2, motivo: 'Cambio' }).then(() => true),
            () => despachar({ uid: 'F6G7H8I9J0', idCanilla: 3, idFormato: 1 })
        ]);
        assert.equal(cambio, true);
        assert.ok([201, 409].includes(desp.statusCode), JSON.stringify(desp.body));
        const servidos = desp.statusCode === 201 ? desp.body.mililitros_servidos / 1000 : 0;
        const litrosDespues = Number((await uno('SELECT sum(litros_restantes) AS l FROM barril WHERE id_barril IN (2, 3)')).l);
        assert.equal(Number((litrosAntes - servidos).toFixed(2)), Number(litrosDespues.toFixed(2)));
        for (const id of [2, 3]) {
            const r = await uno('SELECT b.litros_restantes AS actual, (SELECT sum(delta_litros) FROM movimientostockbarril m WHERE m.id_barril = b.id_barril) AS suma FROM barril b WHERE b.id_barril = $1', [id]);
            assert.equal(Number(r.suma), r.actual, `barril ${id}`);
        }
    });
});
