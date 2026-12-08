// Unitarias con dobles (patrón AAA): las operaciones de stock invalidan la caché del
// resumen (stock:resumen:cervezas) solo después de confirmar el cambio en la base.
const test = require('node:test');
const assert = require('node:assert/strict');

let estado;
const install = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
// Cliente falso de pg: si estado.errorBase está definido, la función de stock lo lanza.
const fakeClient = {
    query: async (texto) => {
        if (/sp_\w+\(/.test(texto) && estado.errorBase) throw estado.errorBase;
        return { rows: [{ id_barril: 3, estado_nuevo: 'Retirado' }], rowCount: 1 };
    }
};
install('../config/db', {
    query: (...args) => fakeClient.query(...args),
    // Igual que el real: COMMIT si fn termina bien, ROLLBACK si lanza.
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
        del: async (key) => {
            if (estado.redisCaido) throw new Error('Redis caído');
            estado.eventos.push(`del:${key}`);
        }
    })
});
const { conectarBarril, retirarBarril } = require('../controllers/barrilController');

const fakeRes = () => {
    const res = { statusCode: null, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    res.send = () => res;
    return res;
};
const usuario = { id: 1, id_empleado: 1 };

test.beforeEach(() => {
    estado = { eventos: [], redisCaido: false, errorBase: null };
});

test('conectar barril: invalida stock:resumen:cervezas después del commit', async () => {
    // Arrange
    const res = fakeRes();
    // Act
    await conectarBarril({ body: { id_barril: 8, id_canilla: 8 }, usuario }, res);
    // Assert
    assert.equal(res.statusCode, 200);
    assert.deepEqual(estado.eventos, ['commit', 'del:stock:resumen:cervezas']);
});

test('conectar barril: canilla ocupada (OM130) → 409 y no toca la caché', async () => {
    // Arrange
    estado.errorBase = Object.assign(new Error('La canilla ya tiene un barril conectado.'), { code: 'OM130' });
    const res = fakeRes();
    // Act
    await conectarBarril({ body: { id_barril: 8, id_canilla: 1 }, usuario }, res);
    // Assert
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.codigo, 'CANILLA_OCUPADA');
    assert.deepEqual(estado.eventos, ['rollback']);
});

test('retirar barril: invalida la caché después del commit', async () => {
    // Arrange
    const res = fakeRes();
    // Act
    await retirarBarril({ params: { id: 3 }, body: { motivo: 'Fin de temporada' }, query: {}, usuario }, res);
    // Assert
    assert.equal(res.statusCode, 200);
    assert.deepEqual(estado.eventos, ['commit', 'del:stock:resumen:cervezas']);
});

test('retirar barril: con Redis caído la operación igual responde 200', async () => {
    // Arrange
    estado.redisCaido = true;
    const res = fakeRes();
    // Act
    await retirarBarril({ params: { id: 3 }, body: {}, query: { motivo: 'Rotura' }, usuario }, res);
    // Assert: el cambio ya está confirmado; la caché vence sola por TTL (60 s)
    assert.equal(res.statusCode, 200);
    assert.deepEqual(estado.eventos, ['commit']);
});
