// Seguridad (etapa 3), unitarias con supertest sobre la app real.
// La base y Redis se reemplazan por dobles en memoria (patrón AAA).
// Casos: login ok, contraseña mala, bloqueo, token vencido, refresh con rotación, logout,
// 403 auditado, 200 con permiso, comprobante sin firma, CORS, recarga, rate limit y arranque sin secretos.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');

process.env.JWT_SECRET = 'jwt-de-prueba-0123456789-0123456789-abcdef';
process.env.COMPROBANTE_SECRET = 'comprobante-de-prueba-0123456789-0123456789';
process.env.CLIENT_ORIGIN = 'http://localhost:8080';
process.env.TRUST_PROXY = '1'; // cada test usa su propia IP (X-Forwarded-For) para el rate limit

const PERMISOS = {
    1: ['barriles.operar', 'precios.cambiar', 'reportes.ver', 'stock.ajustar', 'stock.recepcionar', 'stock.ver', 'tarjetas.recargar', 'usuarios.gestionar'],
    2: ['barriles.operar', 'precios.cambiar', 'reportes.ver', 'stock.ajustar', 'stock.recepcionar', 'stock.ver', 'tarjetas.recargar'],
    3: ['stock.ver', 'tarjetas.recargar'],
    4: ['despachos.operar']
};
const ROLES = { 1: 'Admin', 2: 'Encargado', 3: 'Cajero', 4: 'Terminal' };
const PASSWORD = 'clave-correcta-123';
const HASH = bcrypt.hashSync(PASSWORD, 4); // costo bajo solo en el doble: el servicio usa 12

let db;
const nuevoEstado = () => ({
    usuarios: [
        { id_usuario: 1, nombre: 'Ana Admin', email: 'admin@ombu.test', id_rol: 1, id_empleado: 1 },
        { id_usuario: 2, nombre: 'Eva Encargada', email: 'encargado@ombu.test', id_rol: 2, id_empleado: 3 },
        { id_usuario: 3, nombre: 'Caro Cajera', email: 'cajero@ombu.test', id_rol: 3, id_empleado: 2 },
        { id_usuario: 4, nombre: 'Terminal 1', email: 'terminal1@ombu.test', id_rol: 4, id_empleado: null },
        { id_usuario: 5, nombre: 'Ex Empleado', email: 'inactivo@ombu.test', id_rol: 3, id_empleado: null, activo: false }
    ].map((u) => ({ activo: true, intentos_fallidos: 0, bloqueado_hasta: null, password_hash: HASH, ...u, rol: ROLES[u.id_rol] })),
    auditoria: [],
    redis: new Map(),
    tarjetas: { A1B2C3D4E5: { id_tarjeta: 'A1B2C3D4E5', saldo_actual: 1000, estado: 'Activa' } },
    recargas: []
});

const install = (modulo, exports) => {
    const id = require.resolve(modulo);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};

// ---- Doble de la base: responde según la consulta ----
const usuarioPorId = (id) => db.usuarios.find((u) => u.id_usuario === Number(id));
const consulta = async (texto, p = []) => {
    if (/lower\(u\.email\) = lower\(\$1\)/.test(texto)) {
        const u = db.usuarios.find((x) => x.email === String(p[0]).toLowerCase());
        return { rows: u ? [{ ...u }] : [] };
    }
    if (/WHERE u\.id_usuario = \$1/.test(texto)) {
        const u = usuarioPorId(p[0]);
        return { rows: u ? [{ ...u }] : [] };
    }
    if (/SELECT password_hash FROM usuario/.test(texto)) {
        const u = usuarioPorId(p[0]);
        return { rows: u ? [{ password_hash: u.password_hash }] : [] };
    }
    if (/FROM rol_permiso rp/.test(texto)) return { rows: PERMISOS[p[0]].map((codigo) => ({ codigo })) };
    if (/SET intentos_fallidos = CASE/.test(texto)) {
        const u = usuarioPorId(p[0]);
        if (u.intentos_fallidos + 1 >= p[1]) {
            u.intentos_fallidos = 0;
            u.bloqueado_hasta = new Date(Date.now() + p[2] * 60000);
        } else {
            u.intentos_fallidos += 1;
        }
        return { rows: [{ intentos_fallidos: u.intentos_fallidos, bloqueado_hasta: u.bloqueado_hasta }], rowCount: 1 };
    }
    if (/ultimo_acceso = now\(\)/.test(texto)) {
        Object.assign(usuarioPorId(p[0]), { intentos_fallidos: 0, bloqueado_hasta: null });
        return { rows: [], rowCount: 1 };
    }
    if (/INSERT INTO auditoria_acceso/.test(texto)) {
        db.auditoria.push({ id_usuario: p[0], email_intentado: p[1], accion: p[2], recurso: p[3], ip: p[4], resultado: p[5] });
        return { rows: [], rowCount: 1 };
    }
    if (/FROM canilla c/.test(texto)) return { rows: [{ id_canilla: 1, numero: 1, estado: 'Activa' }] };
    if (/FROM tarjetanfc t/.test(texto)) return { rows: Object.values(db.tarjetas) };
    if (/FROM despacho d/.test(texto)) {
        return { rows: [{ id_despacho: p[0], mililitros_servidos: 500, precio_cobrado: 3500, monto_compensacion: 0,
            fecha_hora: new Date(), id_canilla: 1, id_barril: 1, id_formato: 2, formato_nombre: 'Pinta',
            cerveza_nombre: 'Caravana IPA', id_tarjeta: 'A1B2C3D4E5', saldo_actual: 3000, id_cliente: 1,
            cliente_nombre: 'Juan', cliente_apellido: 'Pérez' }] };
    }
    // Recarga (dentro de la transacción)
    if (/FROM tarjetanfc WHERE id_tarjeta = \$1 FOR UPDATE/.test(texto)) {
        const t = db.tarjetas[p[0]];
        return { rows: t ? [{ ...t }] : [] };
    }
    if (/SET saldo_actual = saldo_actual \+ \$2/.test(texto)) {
        const t = db.tarjetas[p[0]];
        t.saldo_actual += p[1];
        return { rows: [{ id_tarjeta: t.id_tarjeta, saldo_actual: t.saldo_actual }], rowCount: 1 };
    }
    if (/INSERT INTO recarga/.test(texto)) {
        db.recargas.push({ id_tarjeta: p[0], id_empleado: p[1], monto: p[2], medio_pago: p[3] });
        return { rows: [{ id_recarga: db.recargas.length, fecha_hora: new Date() }] };
    }
    // Stock: la lógica está en la base; el doble responde como las funciones de 006_stock_api.sql
    if (/set_config\('ombu\.stock_usuario'/.test(texto)) return { rows: [{}] };
    if (/count\(\*\)::int AS total FROM movimientostockbarril/.test(texto)) return { rows: [{ total: 0 }] };
    if (/sp_conectar_barril|sp_cambiar_barril_canilla/.test(texto)) {
        return { rows: [{ id_canilla: p[0], id_barril_anterior: null, id_barril_nuevo: p[1], estado_barril: 'Conectado', estado_canilla: 'Activa' }] };
    }
    return { rows: [], rowCount: 0 };
};
install('../config/db', {
    query: consulta,
    withTransaction: async (fn) => fn({ query: consulta }),
    ping: async () => {},
    pool: { end: async () => {} }
});

// ---- Doble de Redis (refresh tokens y caché) ----
install('../config/redis', {
    guardarRefresh: async (hash, idUsuario) => {
        db.redis.set(`auth:refresh:${hash}`, idUsuario);
    },
    consumirRefresh: async (hash) => {
        const id = db.redis.get(`auth:refresh:${hash}`);
        db.redis.delete(`auth:refresh:${hash}`);
        return id === undefined ? null : { id_usuario: id };
    },
    revocarRefreshDeUsuario: async (idUsuario) => {
        for (const [k, v] of db.redis) if (k.startsWith('auth:refresh:') && v === idUsuario) db.redis.delete(k);
        return 0;
    },
    getRedisClient: () => ({ del: async () => 1, get: async () => null, status: 'end' }),
    setNfcSession: async () => true,
    getNfcSession: async () => null
});

const app = require('../index');
const { emitirAccessToken } = require('../services/authService');
const { urlFirmada } = require('../services/comprobanteFirma');

let ipSecuencia = 0;
const nuevaIp = () => `10.0.0.${++ipSecuencia}`;
const tokenDe = (idUsuario) => {
    const u = usuarioPorId(idUsuario);
    return emitirAccessToken(u, PERMISOS[u.id_rol]);
};
const login = (email, password, ip = nuevaIp()) =>
    request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email, password });
const cookieRefresh = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('ombu_refresh='));
const valorCookie = (cookie) => cookie.split(';')[0];

describe('Seguridad: autenticación, permisos y recargas', () => {
    beforeEach(() => { db = nuevoEstado(); });

    it('login ok: 200 con JWT de 15 min y refresh en cookie httpOnly; audita el ingreso', async () => {
        // Act
        const res = await login('ADMIN@ombu.test', PASSWORD);
        // Assert
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.expires_in, 900);
        assert.equal(res.body.usuario.rol, 'Admin');
        assert.ok(res.body.usuario.permisos.includes('usuarios.gestionar'));
        assert.equal(res.body.refresh_token, undefined, 'el refresh nunca va en el cuerpo');
        const datos = jwt.decode(res.body.access_token);
        assert.equal(datos.exp - datos.iat, 900);
        assert.equal(datos.rol, 'Admin');
        const cookie = cookieRefresh(res);
        assert.ok(cookie, 'debe setear la cookie de refresh');
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /Secure/);
        assert.match(cookie, /SameSite=Strict/);
        assert.match(cookie, /Path=\/api\/auth/);
        assert.equal(db.auditoria.at(-1).resultado, 'ok');
        assert.equal(db.auditoria.at(-1).accion, 'login');
    });

    it('contraseña mala o email inexistente: el mismo 401 genérico, auditado', async () => {
        // Act
        const mala = await login('admin@ombu.test', 'otra-clave-999');
        const noExiste = await login('nadie@ombu.test', 'otra-clave-999');
        // Assert
        assert.equal(mala.status, 401);
        assert.equal(noExiste.status, 401);
        assert.equal(mala.body.error, noExiste.body.error);
        assert.equal(mala.body.codigo, 'CREDENCIALES_INVALIDAS');
        assert.deepEqual(db.auditoria.map((a) => a.resultado), ['401', '401']);
        assert.equal(db.auditoria[1].email_intentado, 'nadie@ombu.test');
        assert.equal(db.auditoria[1].id_usuario, null);
    });

    it('usuario inactivo: 401 aunque la contraseña sea correcta', async () => {
        const res = await login('inactivo@ombu.test', PASSWORD);
        assert.equal(res.status, 401);
    });

    it('bloqueo: al 5.º intento fallido la cuenta queda bloqueada 15 min (423), aun con la contraseña correcta', async () => {
        // Arrange / Act: 5 intentos fallidos desde la misma IP
        const ip = nuevaIp();
        const codigos = [];
        for (let i = 0; i < 5; i++) codigos.push((await login('cajero@ombu.test', `mala-${i}-xxxx`, ip)).status);
        const conLaCorrecta = await login('cajero@ombu.test', PASSWORD, nuevaIp());
        // Assert
        assert.deepEqual(codigos, [401, 401, 401, 401, 423]);
        assert.equal(conLaCorrecta.status, 423);
        assert.equal(conLaCorrecta.body.codigo, 'CUENTA_BLOQUEADA');
        const minutos = (usuarioPorId(3).bloqueado_hasta - Date.now()) / 60000;
        assert.ok(minutos > 14 && minutos <= 15, `bloqueo de ${minutos} min`);
        assert.ok(db.auditoria.some((a) => a.accion === 'login_bloqueado'));
    });

    it('token vencido: 401 TOKEN_VENCIDO; sin token: 401', async () => {
        // Arrange: JWT válido pero vencido hace 10 s
        const vencido = jwt.sign({ sub: '1', rol: 'Admin', permisos: PERMISOS[1] }, process.env.JWT_SECRET,
            { algorithm: 'HS256', issuer: 'ombu-api', audience: 'ombu-panel', expiresIn: -10 });
        // Act
        const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${vencido}`);
        const sinToken = await request(app).get('/api/canillas');
        const firmadoConOtraClave = await request(app).get('/api/canillas')
            .set('Authorization', `Bearer ${jwt.sign({ sub: '1', permisos: PERMISOS[1] }, 'otra-clave-cualquiera-de-32-caracteres!!')}`);
        // Assert
        assert.equal(res.status, 401);
        assert.equal(res.body.codigo, 'TOKEN_VENCIDO');
        assert.equal(sinToken.status, 401);
        assert.equal(firmadoConOtraClave.status, 401);
    });

    it('refresh: rota el token (el usado deja de servir) y devuelve un JWT nuevo', async () => {
        // Arrange
        const ingreso = await login('encargado@ombu.test', PASSWORD);
        const cookie1 = valorCookie(cookieRefresh(ingreso));
        // Act
        const r1 = await request(app).post('/api/auth/refresh').set('Cookie', cookie1);
        const reuso = await request(app).post('/api/auth/refresh').set('Cookie', cookie1);
        const sinCookie = await request(app).post('/api/auth/refresh');
        // Assert
        assert.equal(r1.status, 200);
        assert.ok(r1.body.access_token);
        const cookie2 = cookieRefresh(r1);
        assert.ok(cookie2 && valorCookie(cookie2) !== cookie1, 'debe emitir un refresh nuevo');
        assert.equal(reuso.status, 401);
        assert.equal(sinCookie.status, 401);
    });

    it('logout: 204, borra la cookie y el refresh deja de servir', async () => {
        // Arrange
        const ingreso = await login('cajero@ombu.test', PASSWORD);
        const cookie = valorCookie(cookieRefresh(ingreso));
        // Act
        const salida = await request(app).post('/api/auth/logout').set('Cookie', cookie);
        const despues = await request(app).post('/api/auth/refresh').set('Cookie', cookie);
        // Assert
        assert.equal(salida.status, 204);
        assert.match(cookieRefresh(salida), /ombu_refresh=;/);
        assert.equal(despues.status, 401);
    });

    it('GET /api/auth/me: usuario y permisos actuales', async () => {
        const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${tokenDe(4)}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.usuario.rol, 'Terminal');
        assert.deepEqual(res.body.usuario.permisos, ['despachos.operar']);
    });

    it('rol sin permiso: Cajero que conecta un barril → 403, auditado', async () => {
        // Act
        const res = await request(app).post('/api/barriles/conectar')
            .set('Authorization', `Bearer ${tokenDe(3)}`).send({ id_barril: 8, id_canilla: 8 });
        // Assert
        assert.equal(res.status, 403);
        assert.equal(res.body.codigo, 'SIN_PERMISO');
        const registro = db.auditoria.at(-1);
        assert.equal(registro.resultado, '403');
        assert.equal(registro.id_usuario, 3);
        assert.equal(registro.recurso, 'POST /api/barriles/conectar');
    });

    it('rol con permiso: Encargado que conecta un barril → 200', async () => {
        const res = await request(app).post('/api/barriles/conectar')
            .set('Authorization', `Bearer ${tokenDe(2)}`).send({ id_barril: 8, id_canilla: 8 });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    });

    it('rol sin permiso: Cajero que cambia el barril de una canilla → 403; el Encargado → 200', async () => {
        const cajero = await request(app).post('/api/canillas/1/cambiar-barril')
            .set('Authorization', `Bearer ${tokenDe(3)}`).send({ id_barril: 8, motivo: 'Cambio' });
        const encargado = await request(app).post('/api/canillas/1/cambiar-barril')
            .set('Authorization', `Bearer ${tokenDe(2)}`).send({ id_barril: 8, motivo: 'Cambio' });
        assert.equal(cajero.status, 403);
        assert.equal(db.auditoria.at(-1).recurso, 'POST /api/canillas/1/cambiar-barril');
        assert.equal(encargado.status, 200, JSON.stringify(encargado.body));
        assert.equal(encargado.body.cambio.id_barril_nuevo, 8);
    });

    it('matriz de stock: el Cajero consulta (resumen, depósito, movimientos) pero no recibe, ajusta ni retira', async () => {
        const token = tokenDe(3);
        const ver = await Promise.all(['/api/stock/resumen', '/api/stock/deposito', '/api/stock/movimientos']
            .map((ruta) => request(app).get(ruta).set('Authorization', `Bearer ${token}`)));
        assert.deepEqual(ver.map((r) => r.status), [200, 200, 200]);
        const operar = await Promise.all([
            request(app).post('/api/stock/recepciones').set('Authorization', `Bearer ${token}`).send({}),
            request(app).get('/api/stock/catalogo').set('Authorization', `Bearer ${token}`),
            request(app).post('/api/barriles/8/ajuste').set('Authorization', `Bearer ${token}`).send({ litros: 1, motivo: 'x' }),
            request(app).post('/api/barriles/8/desconectar').set('Authorization', `Bearer ${token}`).send({ motivo: 'x' }),
            request(app).delete('/api/barriles/8').set('Authorization', `Bearer ${token}`).send({ motivo: 'x' })
        ]);
        assert.deepEqual(operar.map((r) => r.status), [403, 403, 403, 403, 403]);
        const terminal = await request(app).get('/api/stock/resumen').set('Authorization', `Bearer ${tokenDe(4)}`);
        assert.equal(terminal.status, 403);
    });

    it('matriz: la Terminal no lista tarjetas (403) y el Cajero sí (200); el Admin no despacha (403)', async () => {
        const terminal = await request(app).get('/api/nfc/tarjetas').set('Authorization', `Bearer ${tokenDe(4)}`);
        const cajero = await request(app).get('/api/nfc/tarjetas').set('Authorization', `Bearer ${tokenDe(3)}`);
        const adminDespacha = await request(app).post('/api/despachos').set('Authorization', `Bearer ${tokenDe(1)}`).send({});
        const cajeroUsuarios = await request(app).get('/api/usuarios').set('Authorization', `Bearer ${tokenDe(3)}`);
        assert.equal(terminal.status, 403);
        assert.equal(cajero.status, 200);
        assert.equal(adminDespacha.status, 403);
        assert.equal(cajeroUsuarios.status, 403);
    });

    it('el alias /api/v1/canillas ya no existe', async () => {
        const res = await request(app).get('/api/v1/canillas').set('Authorization', `Bearer ${tokenDe(1)}`);
        assert.equal(res.status, 404);
    });

    it('comprobante: sin firma o con id cambiado → 401; con el enlace firmado → PDF', async () => {
        // Arrange
        const firmado = urlFirmada('2505');
        const otroId = firmado.replace('/2505/', '/2504/');
        // Act
        const sinFirma = await request(app).get('/api/despachos/2505/comprobante');
        const adivinado = await request(app).get(otroId);
        const ok = await request(app).get(firmado);
        // Assert
        assert.equal(sinFirma.status, 401);
        assert.equal(adivinado.status, 401);
        assert.equal(ok.status, 200);
        assert.match(ok.headers['content-type'], /application\/pdf/);
    });

    it('comprobante: un enlace vencido → 401', async () => {
        const vencido = urlFirmada('2505', Math.floor(Date.now() / 1000) - 3600);
        const res = await request(app).get(vencido);
        assert.equal(res.status, 401);
    });

    it('CORS: un origen no permitido no recibe cabeceras CORS; el permitido sí, con credentials', async () => {
        const ajeno = await request(app).get('/api/health').set('Origin', 'http://evil.example');
        const propio = await request(app).get('/api/health').set('Origin', 'http://localhost:8080');
        const preflight = await request(app).options('/api/auth/login')
            .set('Origin', 'http://evil.example').set('Access-Control-Request-Method', 'POST');
        assert.equal(ajeno.headers['access-control-allow-origin'], undefined);
        assert.equal(preflight.headers['access-control-allow-origin'], undefined);
        assert.equal(propio.headers['access-control-allow-origin'], 'http://localhost:8080');
        assert.equal(propio.headers['access-control-allow-credentials'], 'true');
    });

    it('recarga: Cajero recarga $500 y queda registrado su empleado', async () => {
        const res = await request(app).post('/api/tarjetas/A1B2C3D4E5/recargas')
            .set('Authorization', `Bearer ${tokenDe(3)}`).send({ monto: 500, medio_pago: 'Efectivo' });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.recarga.saldo_anterior, 1000);
        assert.equal(res.body.recarga.saldo_actual, 1500);
        assert.deepEqual(db.recargas, [{ id_tarjeta: 'A1B2C3D4E5', id_empleado: 2, monto: 500, medio_pago: 'Efectivo' }]);
    });

    it('recarga: monto inválido (negativo, 3 decimales, texto, excedido) o medio de pago inválido → 400', async () => {
        const token = `Bearer ${tokenDe(3)}`;
        const casos = [
            { monto: -100, medio_pago: 'Efectivo' },
            { monto: 10.555, medio_pago: 'Efectivo' },
            { monto: '100; DROP TABLE recarga', medio_pago: 'Efectivo' },
            { monto: 100001, medio_pago: 'Efectivo' },
            { monto: 100, medio_pago: 'Cheque' }
        ];
        for (const cuerpo of casos) {
            const res = await request(app).post('/api/tarjetas/A1B2C3D4E5/recargas').set('Authorization', token).send(cuerpo);
            assert.equal(res.status, 400, JSON.stringify(cuerpo));
        }
        assert.equal(db.recargas.length, 0);
        assert.equal(db.tarjetas.A1B2C3D4E5.saldo_actual, 1000);
    });

    it('recarga: la Terminal no puede (403) y un usuario sin empleado tampoco (409)', async () => {
        const terminal = await request(app).post('/api/tarjetas/A1B2C3D4E5/recargas')
            .set('Authorization', `Bearer ${tokenDe(4)}`).send({ monto: 100, medio_pago: 'Efectivo' });
        const sinEmpleado = emitirAccessToken({ ...usuarioPorId(3), id_empleado: null }, PERMISOS[3]);
        const cajeroSinEmpleado = await request(app).post('/api/tarjetas/A1B2C3D4E5/recargas')
            .set('Authorization', `Bearer ${sinEmpleado}`).send({ monto: 100, medio_pago: 'Efectivo' });
        assert.equal(terminal.status, 403);
        assert.equal(cajeroSinEmpleado.status, 409);
        assert.equal(cajeroSinEmpleado.body.codigo, 'USUARIO_SIN_EMPLEADO');
    });

    it('rate limit del login: el pedido 11 en un minuto desde la misma IP → 429', async () => {
        const ip = nuevaIp();
        const codigos = [];
        for (let i = 0; i < 11; i++) codigos.push((await login('nadie@ombu.test', 'x', ip)).status);
        assert.deepEqual(codigos.slice(0, 10), Array(10).fill(401));
        assert.equal(codigos[10], 429);
    });

    it('sin JWT_SECRET la API no arranca', () => {
        const resultado = spawnSync(process.execPath, [path.join(__dirname, '..', 'index.js')], {
            env: { ...process.env, JWT_SECRET: '', COMPROBANTE_SECRET: '', PORT: '0' },
            encoding: 'utf8',
            timeout: 15000
        });
        assert.equal(resultado.status, 1);
        assert.match(resultado.stderr, /Falta JWT_SECRET/);
    });
});
