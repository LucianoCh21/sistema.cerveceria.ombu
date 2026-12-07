// Unitarias con dobles (patrón AAA): conectar/retirar barril invalidan la caché
// del resumen de stock sólo después de confirmar el cambio en la base.
const test = require('node:test');
const assert = require('node:assert/strict');

let estado;
const install = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
// Cliente falso de pg: devuelve en orden los resultados encolados en estado.resultados.
const fakeClient = {
    query: async () => {
        estado.queries++;
        return estado.resultados.shift() || { rows: [], rowCount: 1 };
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

test.beforeEach(() => {
    estado = { resultados: [], eventos: [], queries: 0, redisCaido: false };
});

test('conectar barril: invalida stock:muro:resumen después del commit', async () => {
    // Arrange: lock de la canilla, canilla libre, barril sin canilla (no 'Conectado' ni 'Agotado') y UPDATE que afecta 1 fila
    estado.resultados = [{ rows: [{ id_canilla: 8 }] }, { rows: [] }, { rows: [{ estado: 'Retirado', id_canilla: null }] }, { rows: [], rowCount: 1 }];
    const req = { body: { id_barril: 2, id_canilla: 8 }, usuario: { id: 1, id_empleado: 1 } };
    const res = fakeRes();
    // Act
    await conectarBarril(req, res);
    // Assert
    assert.equal(res.statusCode, 200);
    assert.deepEqual(estado.eventos, ['commit', 'del:stock:muro:resumen']);
});

test('conectar barril: si la canilla está ocupada responde 409 y no toca la caché', async () => {
    // Arrange: lock de la canilla; ya hay un barril conectado en ella
    estado.resultados = [{ rows: [{ id_canilla: 1 }] }, { rows: [{ id_barril: 1 }] }];
    const res = fakeRes();
    // Act
    await conectarBarril({ body: { id_barril: 2, id_canilla: 1 }, usuario: { id: 1, id_empleado: 1 } }, res);
    // Assert: 409 (conflicto), antes 400
    assert.equal(res.statusCode, 409);
    assert.deepEqual(estado.eventos, ['rollback']);
});

test('retirar barril: invalida la caché después del UPDATE', async () => {
    // Arrange: el barril existe y está conectado
    estado.resultados = [{ rows: [{ id_barril: 3, estado: 'Conectado' }] }, { rows: [], rowCount: 1 }];
    const res = fakeRes();
    // Act
    await retirarBarril({ params: { id: 3 } }, res);
    // Assert
    assert.equal(res.statusCode, 204);
    assert.deepEqual(estado.eventos, ['del:stock:muro:resumen']);
});

test('retirar barril: con Redis caído la operación igual responde 204', async () => {
    // Arrange
    estado.resultados = [{ rows: [{ id_barril: 3, estado: 'Conectado' }] }, { rows: [], rowCount: 1 }];
    estado.redisCaido = true;
    const res = fakeRes();
    // Act
    await retirarBarril({ params: { id: 3 } }, res);
    // Assert: el cambio ya está confirmado; la caché vence sola por TTL (60 s)
    assert.equal(res.statusCode, 204);
});
