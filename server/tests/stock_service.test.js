// Unitarias con dobles (patrón AAA): recepción, historial y resumen del módulo de stock.
const test = require('node:test');
const assert = require('node:assert/strict');

let estado;
const install = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
let siguienteBarril;
const fakeClient = {
    query: async (texto, params) => {
        estado.consultas.push({ texto, params });
        if (/INSERT INTO recepcionbarriles/.test(texto)) {
            if (estado.remitoRepetido) {
                throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'uq_recepcionbarriles_proveedor_remito' });
            }
            return { rows: [{ id_recepcion: 50, id_proveedor: params[0], numero_remito: params[2] }] };
        }
        if (/INSERT INTO barril/.test(texto)) return { rows: [{ id_barril: ++siguienteBarril, estado: 'En depósito' }] };
        if (/INSERT INTO detallerecepcionbarril/.test(texto)) {
            if (estado.errorTrigger) throw Object.assign(new Error('La recepción requiere un barril ... del proveedor'), { code: 'OM101' });
            return { rows: [{ id_detalle: 1 }] };
        }
        if (/count\(\*\)::int AS total/.test(texto)) return { rows: [{ total: 60 }] };
        if (/FROM vw_stock_cervezas/.test(texto)) { estado.lecturasBase++; return { rows: [{ cerveza: 'Honey', alerta_stock: 'SIN STOCK' }] }; }
        return { rows: [], rowCount: 1 };
    }
};
install('../config/db', {
    query: (...a) => fakeClient.query(...a),
    withTransaction: async (fn) => {
        try {
            const r = await fn(fakeClient);
            estado.eventos.push('commit');
            return r;
        } catch (e) {
            estado.eventos.push('rollback');
            throw e;
        }
    }
});
install('../config/redis', {
    getRedisClient: () => ({
        get: async (k) => estado.cache.get(k) || null,
        set: async (k, v) => { estado.cache.set(k, v); },
        del: async (k) => { estado.cache.delete(k); estado.eventos.push(`del:${k}`); }
    })
});
const stockService = require('../services/stockService');

const usuario = { id: 7, id_empleado: 1 };
const recepcion = () => ({
    id_proveedor: 3, numero_remito: 'BLU-001', observaciones: 'Entrega del martes',
    barriles: [{ id_cerveza: 6, litros: 30, lote: 'L1' }, { id_cerveza: 7, litros: '30.00' }]
});

test.beforeEach(() => {
    estado = { consultas: [], eventos: [], cache: new Map(), lecturasBase: 0, remitoRepetido: false, errorTrigger: false };
    siguienteBarril = 100;
});

test('recepción ok: cabecera, un barril En depósito y su detalle por línea, en una sola transacción', async () => {
    // Act
    const r = await stockService.registrarRecepcion(usuario, recepcion());
    // Assert
    assert.equal(r.id_recepcion, 50);
    assert.deepEqual(r.barriles.map((b) => b.id_barril), [101, 102]);
    const orden = estado.consultas.map((c) => c.texto.match(/set_config|INSERT INTO (\w+)/)[0]);
    assert.deepEqual(orden, ['set_config', 'INSERT INTO recepcionbarriles', 'INSERT INTO barril', 'INSERT INTO detallerecepcionbarril',
        'INSERT INTO barril', 'INSERT INTO detallerecepcionbarril']);
    // Empleado del JWT en la cabecera
    assert.deepEqual(estado.consultas[1].params, [3, 1, 'BLU-001', 'Entrega del martes']);
    assert.deepEqual(estado.eventos, ['commit', 'del:stock:resumen:cervezas']);
});

test('recepción con remito repetido → 409 REMITO_DUPLICADO y rollback', async () => {
    estado.remitoRepetido = true;
    await assert.rejects(stockService.registrarRecepcion(usuario, recepcion()), { status: 409, codigo: 'REMITO_DUPLICADO' });
    assert.deepEqual(estado.eventos, ['rollback']);
});

test('recepción con una cerveza de otro proveedor (OM101 del trigger) → 400 y rollback de todo', async () => {
    estado.errorTrigger = true;
    await assert.rejects(stockService.registrarRecepcion(usuario, recepcion()), { status: 400, codigo: 'RECEPCION_INVALIDA' });
    assert.deepEqual(estado.eventos, ['rollback']);
});

test('recepción con datos inválidos → 400 sin tocar la base', async () => {
    const invalidas = [
        { ...recepcion(), barriles: [] },
        { ...recepcion(), numero_remito: '  ' },
        { ...recepcion(), id_proveedor: 'x' },
        { ...recepcion(), barriles: [{ id_cerveza: 6, litros: 0 }] },
        { ...recepcion(), barriles: [{ id_cerveza: 6, litros: 'mucho' }] },
        { ...recepcion(), barriles: [null] }
    ];
    for (const cuerpo of invalidas) {
        await assert.rejects(stockService.registrarRecepcion(usuario, cuerpo), { status: 400 });
    }
    assert.equal(estado.consultas.length, 0);
});

test('historial: filtros como parámetros, "hasta" incluye el día completo y paginado', async () => {
    // Act
    const r = await stockService.movimientos({ desde: '2026-12-01', hasta: '2026-12-08', id_barril: '8', id_cerveza: '1', tipo: 'Conexion', pagina: '2', por_pagina: '25' });
    // Assert
    const consulta = estado.consultas.find((c) => /LIMIT/.test(c.texto));
    assert.deepEqual(consulta.params, ['2026-12-01', '2026-12-09', 8, 1, 'Conexion', 25, 25]);
    assert.match(consulta.texto, /m\.fecha_hora >= \$1 AND m\.fecha_hora < \$2 AND m\.id_barril = \$3 AND m\.id_cerveza = \$4 AND m\.tipo_movimiento = \$5/);
    assert.deepEqual({ pagina: r.pagina, por_pagina: r.por_pagina, total: r.total, paginas: r.paginas }, { pagina: 2, por_pagina: 25, total: 60, paginas: 3 });
});

test('historial: tipo o fecha inválidos → 400; por_pagina se limita a 100', async () => {
    await assert.rejects(stockService.movimientos({ tipo: 'Robo' }), { status: 400 });
    await assert.rejects(stockService.movimientos({ desde: "2026-01-01' OR 1=1" }), { status: 400 });
    const r = await stockService.movimientos({ por_pagina: '5000' });
    assert.equal(r.por_pagina, 100);
});

test('resumen: la segunda lectura sale de Redis; una operación de stock la invalida', async () => {
    const a = await stockService.resumen();
    const b = await stockService.resumen();
    assert.equal(a.origen, 'postgres');
    assert.equal(b.origen, 'redis-cache');
    assert.equal(estado.lecturasBase, 1);
    await stockService.registrarRecepcion(usuario, recepcion());
    const c = await stockService.resumen();
    assert.equal(c.origen, 'postgres');
    assert.equal(c.data[0].alerta_stock, 'SIN STOCK');
});
