// Unitarias con dobles (patrón AAA): las reglas de conexión, cambio, ajuste y retiro las
// aplica la base (funciones de 002/006). Acá se prueba que la API traduzca cada error
// OM1xx al HTTP correcto, que tome el empleado del JWT y que marque el usuario.
const test = require('node:test');
const assert = require('node:assert/strict');

let estado;
const install = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
const fakeClient = {
    query: async (texto, params) => {
        estado.consultas.push({ texto, params });
        if (/sp_\w+\(/.test(texto) && estado.errorBase) throw estado.errorBase;
        return { rows: [{ ok: true }], rowCount: 1 };
    }
};
install('../config/db', {
    query: (...a) => fakeClient.query(...a),
    withTransaction: async (fn) => {
        estado.transacciones++;
        return fn(fakeClient);
    }
});
install('../config/redis', { getRedisClient: () => ({ del: async () => {} }) });
const barrilController = require('../controllers/barrilController');
const { cambiarBarril } = require('../controllers/stockController');

const fakeRes = () => {
    const res = { statusCode: null, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    res.send = () => res;
    return res;
};
const usuario = { id: 7, id_empleado: 1 };
const errorBase = (code) => Object.assign(new Error(`mensaje de la base ${code}`), { code });
const llamada = (re) => estado.consultas.find((c) => re.test(c.texto));

test.beforeEach(() => {
    estado = { consultas: [], transacciones: 0, errorBase: null };
});

const casos = [
    // [código de la base, operación, status, código de la API]
    ['OM126', 'cambiar', 409, 'BARRIL_NO_DISPONIBLE'],   // barril vacío o retirado
    ['OM125', 'cambiar', 409, 'BARRIL_YA_CONECTADO'],
    ['OM121', 'cambiar', 409, 'CANILLA_NO_DISPONIBLE'],
    ['OM120', 'cambiar', 404, 'CANILLA_NO_ENCONTRADA'],
    ['OM124', 'cambiar', 404, 'BARRIL_NO_ENCONTRADO'],
    ['OM122', 'cambiar', 409, 'EMPLEADO_NO_HABILITADO'],
    ['OM113', 'ajuste', 409, 'BARRIL_CONECTADO'],         // ajuste de un barril conectado
    ['OM114', 'ajuste', 400, 'LITROS_FUERA_DE_RANGO'],
    ['OM119', 'ajuste', 400, 'AJUSTE_SIN_CAMBIOS'],
    ['OM112', 'ajuste', 404, 'BARRIL_NO_ENCONTRADO'],
    ['OM134', 'desconectar', 409, 'BARRIL_NO_CONECTADO'],
    ['OM135', 'retirar', 409, 'BARRIL_CONECTADO'],
    ['OM136', 'retirar', 409, 'ESTADO_NO_PERMITIDO'],
    ['OM133', 'retirar', 404, 'BARRIL_NO_ENCONTRADO']
];
const operaciones = {
    cambiar: (res) => cambiarBarril({ params: { id: '2' }, body: { id_barril: 8, motivo: 'Cambio' }, usuario }, res),
    ajuste: (res) => barrilController.ajustarBarril({ params: { id: '9' }, body: { litros: 5, motivo: 'Merma' }, usuario }, res),
    desconectar: (res) => barrilController.desconectarBarril({ params: { id: '9' }, body: { motivo: 'Limpieza' }, usuario }, res),
    retirar: (res) => barrilController.retirarBarril({ params: { id: '9' }, body: { motivo: 'Baja' }, query: {}, usuario }, res)
};

for (const [codigo, op, status, codigoApi] of casos) {
    test(`${op}: error ${codigo} de la base → ${status} ${codigoApi}`, async () => {
        // Arrange
        estado.errorBase = errorBase(codigo);
        const res = fakeRes();
        // Act
        await operaciones[op](res);
        // Assert: status y código propios; el mensaje es el de la base
        assert.equal(res.statusCode, status);
        assert.equal(res.body.codigo, codigoApi);
        assert.equal(res.body.error, `mensaje de la base ${codigo}`);
    });
}

test('un error inesperado de la base responde 500 sin detalles', async () => {
    estado.errorBase = errorBase('XX000');
    const res = fakeRes();
    const original = console.error;
    console.error = () => {};
    try {
        await operaciones.cambiar(res);
    } finally {
        console.error = original;
    }
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.codigo, 'ERROR_INTERNO');
});

test('cambiar barril: llama a sp_cambiar_barril_canilla con el empleado del JWT, no el del cuerpo', async () => {
    // Arrange: el cuerpo intenta suplantar al empleado 99
    const res = fakeRes();
    // Act
    await cambiarBarril({ params: { id: '2' }, body: { id_barril: '8', motivo: ' Cambio ', id_empleado: 99 }, usuario }, res);
    // Assert
    assert.equal(res.statusCode, 200);
    assert.deepEqual(llamada(/sp_cambiar_barril_canilla/).params, [2, 8, 1, 'Cambio']);
    // El usuario queda en la transacción para el trigger de auditoría
    assert.deepEqual(llamada(/ombu\.stock_usuario/).params, ['7']);
});

test('conectar: llama a sp_conectar_barril (canilla libre) con motivo por defecto', async () => {
    const res = fakeRes();
    await barrilController.conectarBarril({ body: { id_barril: 8, id_canilla: 8, id_empleado_conexion: 99 }, usuario }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(llamada(/sp_conectar_barril/).params, [8, 8, 1, 'Conexión de barril']);
});

test('usuario sin empleado vinculado: 409 y no abre la transacción', async () => {
    const res = fakeRes();
    await cambiarBarril({ params: { id: '2' }, body: { id_barril: 8, motivo: 'x' }, usuario: { id: 9, id_empleado: null } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.codigo, 'USUARIO_SIN_EMPLEADO');
    assert.equal(estado.transacciones, 0);
});

test('datos inválidos se rechazan antes de ir a la base (400)', async () => {
    const pedidos = [
        (res) => cambiarBarril({ params: { id: 'abc' }, body: { id_barril: 8, motivo: 'x' }, usuario }, res),
        (res) => cambiarBarril({ params: { id: '2' }, body: { id_barril: 8 }, usuario }, res),             // sin motivo
        (res) => cambiarBarril({ params: { id: '2' }, body: { id_barril: '8; DROP', motivo: 'x' }, usuario }, res),
        (res) => barrilController.ajustarBarril({ params: { id: '9' }, body: { litros: -1, motivo: 'x' }, usuario }, res),
        (res) => barrilController.ajustarBarril({ params: { id: '9' }, body: { litros: '1.234', motivo: 'x' }, usuario }, res),
        (res) => barrilController.retirarBarril({ params: { id: '9' }, body: {}, query: {}, usuario }, res)
    ];
    for (const pedido of pedidos) {
        const res = fakeRes();
        await pedido(res);
        assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    }
    assert.equal(estado.transacciones, 0);
});
