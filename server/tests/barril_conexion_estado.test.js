// Unitarias con dobles (patrón AAA): conectar barril valida el estado del barril.
// Antes del fix, un barril 'Conectado' en otra canilla se movía en silencio y uno 'Agotado' se reconectaba.
const test = require('node:test');
const assert = require('node:assert/strict');

let estado;
const install = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
// Cliente falso de pg: registra cada UPDATE y devuelve en orden los resultados encolados.
const fakeClient = {
    query: async (texto) => {
        if (/UPDATE\s+barril/i.test(texto)) estado.eventos.push('update');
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
install('../config/redis', { getRedisClient: () => ({ del: async () => {} }) });
const { conectarBarril } = require('../controllers/barrilController');

const fakeRes = () => {
    const res = { statusCode: null, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};
const req = { body: { id_barril: 2, id_canilla: 8, id_empleado_conexion: 1 } };

test.beforeEach(() => {
    estado = { resultados: [], eventos: [] };
});

test('barril conectado en otra canilla: 409 y no se mueve', async () => {
    // Arrange: lock de la canilla 8 (libre); el barril 2 está conectado en la canilla 2
    estado.resultados = [{ rows: [{ id_canilla: 8 }] }, { rows: [] }, { rows: [{ estado: 'Conectado', id_canilla: 2 }] }];
    const res = fakeRes();
    // Act
    await conectarBarril(req, res);
    // Assert
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /ya está conectado en la canilla 2/);
    assert.deepEqual(estado.eventos, ['rollback']);
});

test('barril agotado: 409 y no se reconecta', async () => {
    // Arrange: lock de la canilla 8 (libre); el barril 2 está agotado
    estado.resultados = [{ rows: [{ id_canilla: 8 }] }, { rows: [] }, { rows: [{ estado: 'Agotado', id_canilla: 2 }] }];
    const res = fakeRes();
    // Act
    await conectarBarril(req, res);
    // Assert
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /agotado/);
    assert.deepEqual(estado.eventos, ['rollback']);
});

test('barril inexistente: sigue respondiendo 404 sin commit', async () => {
    // Arrange: lock de la canilla (libre), el barril no existe y el UPDATE no afecta filas
    estado.resultados = [{ rows: [{ id_canilla: 8 }] }, { rows: [] }, { rows: [] }, { rows: [], rowCount: 0 }];
    const res = fakeRes();
    // Act
    await conectarBarril(req, res);
    // Assert
    assert.equal(res.statusCode, 404);
    assert.ok(!estado.eventos.includes('commit'));
});
