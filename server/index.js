const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const amqp = require('amqplib');
const Redis = require('ioredis');
const { ping: pingBaseDeDatos } = require('./config/db');
const { getRedisClient } = require('./config/redis');

const canillaRoutes = require('./routes/canillaRoutes');
const nfcRoutes = require('./routes/nfcRoutes');
const despachoRoutes = require('./routes/despachoRoutes');
const barrilRoutes = require('./routes/barrilRoutes');
const stockRoutes = require('./routes/stockRoutes');
const authRoutes = require('./routes/authRoutes');
const usuarioRoutes = require('./routes/usuarioRoutes');
const tarjetaRoutes = require('./routes/tarjetaRoutes');
const { iniciarOutboxPublisher } = require('./workers/outboxPublisher');

const { protegerApi, autorizar } = require('./middleware/auth');
const { listarRoles } = require('./controllers/usuarioController');
const { validarConfiguracionSeguridad, origenesPermitidos } = require('./config/seguridad');

const app = express();

// Detrás de un proxy (Caddy en el despliegue) req.ip sale de X-Forwarded-For solo si TRUST_PROXY lo indica.
// Se usa para el límite de pedidos del login y la auditoría.
if (process.env.TRUST_PROXY) {
    const valor = process.env.TRUST_PROXY;
    app.set('trust proxy', /^\d+$/.test(valor) ? Number(valor) : valor);
}

// CORS: solo los orígenes de CLIENT_ORIGIN (separados por coma), con cookies (credentials).
// Un origen no listado no recibe cabeceras CORS y el navegador bloquea la respuesta.
// Sin cabecera Origin (curl, mismo origen) no aplica CORS.
const ORIGENES_PERMITIDOS = origenesPermitidos();
app.use(cors({
    origin: (origin, callback) => callback(null, !origin || ORIGENES_PERMITIDOS.includes(origin)),
    credentials: true
}));
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());

// Cabeceras de seguridad globales (Anti-sniffing y Anti-clickjacking)
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
});

// F-09: Endpoint GET /api/health con verificación activa de dependencias (PostgreSQL, Redis y RabbitMQ)
// Las tres verificaciones corren en paralelo y cada una tiene su propio límite de tiempo:
// si una dependencia está caída se informa solo esa, y la respuesta (503) llega en ~5 s como máximo.
const TIMEOUT_HEALTH_DB_MS = 5000;
const TIMEOUT_HEALTH_RABBIT_MS = 1500;

const conTimeout = (promesa, ms, nombre) => {
    let temporizador;
    const limite = new Promise((_, reject) => {
        temporizador = setTimeout(() => reject(new Error(`Timeout ${nombre}`)), ms);
    });
    return Promise.race([promesa, limite]).finally(() => clearTimeout(temporizador));
};

const verificarPostgres = async () => {
    try {
        await conTimeout(pingBaseDeDatos(), TIMEOUT_HEALTH_DB_MS, 'PostgreSQL');
        return 'ok';
    } catch (err) {
        return 'caido';
    }
};

const verificarRedis = async () => {
    try {
        const redisHost = process.env.REDIS_HOST || 'localhost';
        const redisPort = parseInt(process.env.REDIS_PORT || '6379', 10);
        const singletonClient = getRedisClient();

        if (singletonClient.status === 'ready') {
            const pong = await singletonClient.ping();
            return pong === 'PONG' ? 'ok' : 'caido';
        }
        // Sonda rápida sin reintentos infinitos para no colgar el event loop ante desconexiones
        const tempRedis = new Redis({
            host: redisHost,
            port: redisPort,
            password: process.env.REDIS_PASSWORD || undefined,
            connectTimeout: 1000,
            maxRetriesPerRequest: 0,
            retryStrategy: () => null,
            lazyConnect: true
        });
        try {
            await tempRedis.connect();
            const pong = await tempRedis.ping();
            return pong === 'PONG' ? 'ok' : 'caido';
        } catch (_) {
            return 'caido';
        } finally {
            tempRedis.disconnect(false);
        }
    } catch (err) {
        return 'caido';
    }
};

const verificarRabbitmq = async () => {
    try {
        const rabbitUrl = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
        const conexion = amqp.connect(rabbitUrl);
        try {
            const conn = await conTimeout(conexion, TIMEOUT_HEALTH_RABBIT_MS, 'RabbitMQ');
            await conn.close();
            return 'ok';
        } catch (err) {
            // Si la conexión llega después del timeout, se cierra para no dejarla abierta.
            conexion.then((conn) => conn.close()).catch(() => {});
            return 'caido';
        }
    } catch (err) {
        return 'caido';
    }
};

app.get('/api/health', async (req, res) => {
    const [postgresStatus, redisStatus, rabbitmqStatus] = await Promise.all([
        verificarPostgres(),
        verificarRedis(),
        verificarRabbitmq()
    ]);

    const todoOk = postgresStatus === 'ok' && redisStatus === 'ok' && rabbitmqStatus === 'ok';
    const statusCode = todoOk ? 200 : 503;

    return res.status(statusCode).json({
        ok: todoOk,
        servicios: {
            postgres: postgresStatus,
            redis: redisStatus,
            rabbitmq: rabbitmqStatus
        }
    });
});

// Seguridad: todo /api exige JWT salvo la lista explícita RUTAS_PUBLICAS (middleware/auth.js).
// Cada ruta exige además su permiso con autorizar(...).
app.use('/api', protegerApi);

app.use('/api/auth', authRoutes);
app.use('/api/usuarios', usuarioRoutes);
app.get('/api/roles', autorizar('usuarios.gestionar'), listarRoles);
app.use('/api/tarjetas', tarjetaRoutes);

// Enrutamiento de entidades del sistema
app.use('/api/canillas', canillaRoutes);

// Módulo AE2: Lecturas NFC y Despachos (Lucrecia Sabrina Mencia)
app.use('/api/nfc', nfcRoutes);
app.use('/api/despachos', despachoRoutes);

// Módulo AE2: Barriles y Control de Stock (Luciano Chesani) - Rutas protegidas para administración
app.use('/api/barriles', barrilRoutes);
app.use('/api/stock', stockRoutes);

// F-18 & F-21: Exportar 'app' limpio para pruebas automatizadas (supertest)
// El consumidor de RabbitMQ fue desacoplado a su propio proceso worker (workers/stockConsumer.js)
if (require.main === module) {
    // Sin JWT_SECRET / COMPROBANTE_SECRET válidos la API no arranca.
    try {
        validarConfiguracionSeguridad();
    } catch (error) {
        console.error(`❌ ${error.message}`);
        console.error('Definilas en el .env (los nombres están en .env.example). La API no arranca.');
        process.exit(1);
    }
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => {
        console.log(`====================================================`);
        console.log(`🍺 API Cervecería Ombú escuchando en http://localhost:${PORT}`);
        console.log(`📡 Endpoints NFC:       POST /api/nfc/autenticar`);
        console.log(`🍻 Endpoints Despachos: POST /api/despachos`);
        console.log(`📄 Comprobante PDF:     GET  /api/despachos/:id/comprobante`);
        console.log(`📦 Endpoints Barriles:  GET/POST/DELETE /api/barriles`);
        console.log(`🔐 Autenticación:      POST /api/auth/login | refresh | logout`);
        console.log(`❤️  Health Check:        GET  /api/health`);
        console.log(`====================================================`);
    });

    iniciarOutboxPublisher();
}

module.exports = app;