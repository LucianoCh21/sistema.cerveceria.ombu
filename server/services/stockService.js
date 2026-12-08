const { withTransaction } = require('../config/db');
const { getRedisClient } = require('../config/redis');
const stockRepo = require('../repositories/stockRepo');

/**
 * Módulo de stock (etapa 4). Cada operación:
 *  1. valida la forma de los datos (tipos y rangos; las reglas de negocio las aplica la base);
 *  2. abre una transacción, marca el usuario (ombu.stock_usuario) y llama a la función de la base;
 *  3. traduce los errores OM1xx de la base a HTTP (404 / 409 / 400);
 *  4. después del COMMIT invalida la caché del resumen de stock.
 * El empleado sale siempre del usuario logueado (JWT), nunca del cuerpo del pedido.
 */

const CLAVE_CACHE_RESUMEN = 'stock:resumen:cervezas';
const TTL_CACHE_RESUMEN = 60;

const error = (status, codigo, mensaje) => Object.assign(new Error(mensaje), { status, codigo });

// ---------------------------------------------------------------------
// Errores de la base → HTTP. El mensaje es el de la base (ya está en castellano).
// ---------------------------------------------------------------------
const ERRORES_BASE = {
    // No existe
    OM112: [404, 'BARRIL_NO_ENCONTRADO'],
    OM124: [404, 'BARRIL_NO_ENCONTRADO'],
    OM133: [404, 'BARRIL_NO_ENCONTRADO'],
    OM120: [404, 'CANILLA_NO_ENCONTRADA'],
    // El estado no lo permite / canilla ocupada
    OM113: [409, 'BARRIL_CONECTADO'],
    OM118: [409, 'ESTADO_NO_PERMITIDO'],
    OM121: [409, 'CANILLA_NO_DISPONIBLE'],
    OM125: [409, 'BARRIL_YA_CONECTADO'],
    OM126: [409, 'BARRIL_NO_DISPONIBLE'],
    OM127: [409, 'BARRIL_SIN_RECEPCION'],
    OM128: [409, 'CONFLICTO_CONCURRENTE'],
    OM129: [409, 'CONFLICTO_CONCURRENTE'],
    OM130: [409, 'CANILLA_OCUPADA'],
    OM134: [409, 'BARRIL_NO_CONECTADO'],
    OM135: [409, 'BARRIL_CONECTADO'],
    OM136: [409, 'ESTADO_NO_PERMITIDO'],
    // El empleado vinculado al usuario no es Encargado ni de Reposición
    OM110: [409, 'EMPLEADO_NO_HABILITADO'],
    OM122: [409, 'EMPLEADO_NO_HABILITADO'],
    OM131: [409, 'EMPLEADO_NO_HABILITADO'],
    // Datos inválidos
    OM101: [400, 'RECEPCION_INVALIDA'],
    OM111: [400, 'MOTIVO_REQUERIDO'],
    OM123: [400, 'MOTIVO_REQUERIDO'],
    OM132: [400, 'MOTIVO_REQUERIDO'],
    OM114: [400, 'LITROS_FUERA_DE_RANGO'],
    OM115: [400, 'ESTADO_INVALIDO'],
    OM116: [400, 'ESTADO_INVALIDO'],
    OM117: [400, 'ESTADO_INVALIDO'],
    OM119: [400, 'AJUSTE_SIN_CAMBIOS']
};

const PG_UNIQUE = '23505';
const PG_FK = '23503';
const PG_CHECK = '23514';
const PG_RANGO = '22003';

/** Convierte un error de PostgreSQL en uno de negocio ({ status, codigo }); el resto sigue como 500. */
const traducirErrorBase = (err) => {
    if (err.status) return err;
    const mapeo = ERRORES_BASE[err.code];
    if (mapeo) return error(mapeo[0], mapeo[1], err.message);
    if (err.code === PG_UNIQUE && /remito/i.test(err.constraint || '')) {
        return error(409, 'REMITO_DUPLICADO', 'Ese número de remito ya está registrado para el proveedor.');
    }
    if (err.code === PG_UNIQUE && err.constraint === 'uq_barril_canilla_conectado') {
        return error(409, 'CANILLA_OCUPADA', 'La canilla ya tiene un barril conectado.');
    }
    if (err.code === PG_FK) return error(400, 'REFERENCIA_INVALIDA', 'El proveedor o la cerveza indicados no existen.');
    if (err.code === PG_CHECK || err.code === PG_RANGO) return error(400, 'DATOS_INVALIDOS', 'La base rechazó los datos (fuera de rango).');
    return err;
};

// ---------------------------------------------------------------------
// Validación de entrada
// ---------------------------------------------------------------------
const entero = (valor, campo) => {
    const n = typeof valor === 'string' && /^\d+$/.test(valor.trim()) ? Number(valor) : valor;
    if (!Number.isSafeInteger(n) || n <= 0) throw error(400, 'DATOS_INVALIDOS', `${campo} debe ser un entero positivo.`);
    return n;
};

const litrosValidos = (valor, campo, { cero = false } = {}) => {
    const texto = typeof valor === 'number' ? String(valor) : valor;
    if (typeof texto !== 'string' || !/^\d{1,4}(\.\d{1,2})?$/.test(texto.trim())) {
        throw error(400, 'DATOS_INVALIDOS', `${campo} debe ser un número con hasta 2 decimales.`);
    }
    const n = Number(texto);
    if (cero ? n < 0 : n <= 0) throw error(400, 'DATOS_INVALIDOS', `${campo} debe ser ${cero ? 'mayor o igual a' : 'mayor que'} cero.`);
    if (n > 9999.99) throw error(400, 'DATOS_INVALIDOS', `${campo} está fuera de rango.`);
    return n;
};

const textoOpcional = (valor, campo, max) => {
    if (valor === undefined || valor === null || valor === '') return null;
    if (typeof valor !== 'string') throw error(400, 'DATOS_INVALIDOS', `${campo} debe ser texto.`);
    const t = valor.trim();
    if (t.length > max) throw error(400, 'DATOS_INVALIDOS', `${campo} admite hasta ${max} caracteres.`);
    return t || null;
};

const motivoRequerido = (valor) => {
    const t = textoOpcional(valor, 'El motivo', 250);
    if (!t) throw error(400, 'MOTIVO_REQUERIDO', 'Indicá el motivo.');
    return t;
};

const empleadoDe = (usuario) => {
    if (!usuario || !usuario.id_empleado) {
        throw error(409, 'USUARIO_SIN_EMPLEADO', 'Tu usuario no está vinculado a un empleado: no puede operar stock.');
    }
    return usuario.id_empleado;
};

// ---------------------------------------------------------------------
// Caché del resumen
// ---------------------------------------------------------------------
/**
 * Se llama después del COMMIT. Si Redis no responde, la caché vence sola (TTL 60 s):
 * el error se registra pero no hace fallar una operación ya confirmada.
 */
const invalidarCache = async () => {
    try {
        await getRedisClient().del(CLAVE_CACHE_RESUMEN);
    } catch (e) {
        console.warn('No se pudo invalidar la caché de stock:', e.message);
    }
};

/** Corre fn dentro de una transacción con el usuario marcado, traduce errores e invalida la caché. */
const operar = async (usuario, fn) => {
    let resultado;
    try {
        resultado = await withTransaction(async (client) => {
            await stockRepo.marcarUsuario(client, usuario && usuario.id);
            return fn(client);
        });
    } catch (err) {
        throw traducirErrorBase(err);
    }
    await invalidarCache();
    return resultado;
};

// ---------------------------------------------------------------------
// Operaciones
// ---------------------------------------------------------------------
const MAX_BARRILES_POR_RECEPCION = 50;

/**
 * Recepción: cabecera + un barril En depósito por cada línea + su detalle, en UNA transacción.
 * El trigger de detalle valida (proveedor de la cerveza, barril completo) y registra el movimiento.
 */
const registrarRecepcion = async (usuario, cuerpo = {}) => {
    const idProveedor = entero(cuerpo.id_proveedor, 'id_proveedor');
    const numeroRemito = textoOpcional(cuerpo.numero_remito, 'El número de remito', 40);
    if (!numeroRemito) throw error(400, 'DATOS_INVALIDOS', 'Indicá el número de remito.');
    const observaciones = textoOpcional(cuerpo.observaciones, 'Las observaciones', 250);
    if (!Array.isArray(cuerpo.barriles) || cuerpo.barriles.length === 0) {
        throw error(400, 'DATOS_INVALIDOS', 'La recepción necesita al menos un barril.');
    }
    if (cuerpo.barriles.length > MAX_BARRILES_POR_RECEPCION) {
        throw error(400, 'DATOS_INVALIDOS', `Hasta ${MAX_BARRILES_POR_RECEPCION} barriles por recepción.`);
    }
    const barriles = cuerpo.barriles.map((b, i) => ({
        idCerveza: entero(b && b.id_cerveza, `barriles[${i}].id_cerveza`),
        litros: litrosValidos(b && b.litros, `barriles[${i}].litros`),
        lote: textoOpcional(b && b.lote, `barriles[${i}].lote`, 60)
    }));
    const idEmpleado = empleadoDe(usuario);

    return operar(usuario, async (client) => {
        const recepcion = await stockRepo.insertarRecepcion(client, { idProveedor, idEmpleado, numeroRemito, observaciones });
        const creados = [];
        for (const b of barriles) {
            const barril = await stockRepo.insertarBarrilEnDeposito(client, b);
            await stockRepo.insertarDetalle(client, { idRecepcion: recepcion.id_recepcion, idBarril: barril.id_barril, litros: b.litros, lote: b.lote });
            creados.push({ id_barril: barril.id_barril, id_cerveza: b.idCerveza, litros: b.litros, lote: b.lote, estado: barril.estado });
        }
        return { ...recepcion, barriles: creados };
    });
};

const cambiarBarril = async (usuario, idCanilla, cuerpo = {}) => {
    const datos = {
        idCanilla: entero(idCanilla, 'La canilla'),
        idBarril: entero(cuerpo.id_barril, 'id_barril'),
        motivo: motivoRequerido(cuerpo.motivo),
        idEmpleado: empleadoDe(usuario)
    };
    return operar(usuario, (client) => stockRepo.cambiarBarril(client, datos));
};

/** Conexión en una canilla libre (si está ocupada: 409; para reemplazar, cambiar-barril). */
const conectarBarril = async (usuario, cuerpo = {}) => {
    const datos = {
        idCanilla: entero(cuerpo.id_canilla, 'id_canilla'),
        idBarril: entero(cuerpo.id_barril, 'id_barril'),
        motivo: textoOpcional(cuerpo.motivo, 'El motivo', 250) || 'Conexión de barril',
        idEmpleado: empleadoDe(usuario)
    };
    return operar(usuario, (client) => stockRepo.conectarBarril(client, datos));
};

const desconectarBarril = async (usuario, idBarril, cuerpo = {}) => {
    const datos = {
        idBarril: entero(idBarril, 'El barril'),
        motivo: motivoRequerido(cuerpo.motivo),
        idEmpleado: empleadoDe(usuario)
    };
    return operar(usuario, (client) => stockRepo.desconectarBarril(client, datos));
};

const ajustarBarril = async (usuario, idBarril, cuerpo = {}) => {
    const datos = {
        idBarril: entero(idBarril, 'El barril'),
        litros: litrosValidos(cuerpo.litros, 'litros', { cero: true }),
        motivo: motivoRequerido(cuerpo.motivo),
        idEmpleado: empleadoDe(usuario)
    };
    return operar(usuario, (client) => stockRepo.ajustarBarril(client, datos));
};

const retirarBarril = async (usuario, idBarril, cuerpo = {}) => {
    const datos = {
        idBarril: entero(idBarril, 'El barril'),
        motivo: motivoRequerido(cuerpo.motivo),
        idEmpleado: empleadoDe(usuario)
    };
    return operar(usuario, (client) => stockRepo.retirarBarril(client, datos));
};

// ---------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------
/** Resumen por cerveza (vw_stock_cervezas) con caché en Redis; si Redis falla, va a la base. */
const resumen = async () => {
    let redis = null;
    try {
        redis = getRedisClient();
        const enCache = await redis.get(CLAVE_CACHE_RESUMEN);
        if (enCache) return { origen: 'redis-cache', data: JSON.parse(enCache) };
    } catch (_) {
        // Degradación controlada: se sigue con la base.
    }
    const data = await stockRepo.resumenPorCerveza();
    try {
        if (redis) await redis.set(CLAVE_CACHE_RESUMEN, JSON.stringify(data), 'EX', TTL_CACHE_RESUMEN);
    } catch (_) {
        // Sin caché esta vez.
    }
    return { origen: 'postgres', data };
};

const deposito = () => stockRepo.barrilesEnDeposito();
const catalogo = () => stockRepo.catalogoRecepcion();

const TIPOS_MOVIMIENTO = ['SaldoInicial', 'Recepcion', 'Ajuste', 'Conexion', 'Desconexion', 'Despacho', 'Retiro', 'Vaciamiento'];
const POR_PAGINA_MAX = 100;

const fecha = (valor, campo) => {
    if (valor === undefined || valor === '') return null;
    if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(valor) || Number.isNaN(Date.parse(valor))) {
        throw error(400, 'DATOS_INVALIDOS', `${campo} debe ser una fecha (AAAA-MM-DD).`);
    }
    return valor;
};

/**
 * Historial. `hasta` con solo fecha (AAAA-MM-DD) incluye todo ese día.
 * Paginado: pagina (desde 1) y por_pagina (hasta 100).
 */
const movimientos = async (filtros = {}) => {
    const desde = fecha(filtros.desde, 'desde');
    let hasta = fecha(filtros.hasta, 'hasta');
    if (hasta && /^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
        const d = new Date(`${hasta}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + 1);
        hasta = d.toISOString().slice(0, 10);
    }
    const tipo = filtros.tipo || null;
    if (tipo && !TIPOS_MOVIMIENTO.includes(tipo)) {
        throw error(400, 'DATOS_INVALIDOS', `Tipo inválido. Valores: ${TIPOS_MOVIMIENTO.join(', ')}.`);
    }
    const opcional = (v, campo) => (v === undefined || v === '' ? null : entero(v, campo));
    const pagina = opcional(filtros.pagina, 'pagina') || 1;
    const porPagina = Math.min(opcional(filtros.por_pagina, 'por_pagina') || 25, POR_PAGINA_MAX);

    const { total, movimientos: filas } = await stockRepo.movimientos({
        desde, hasta, tipo,
        idBarril: opcional(filtros.id_barril, 'id_barril'),
        idCerveza: opcional(filtros.id_cerveza, 'id_cerveza'),
        limite: porPagina,
        desplazamiento: (pagina - 1) * porPagina
    });
    return { pagina, por_pagina: porPagina, total, paginas: Math.ceil(total / porPagina), movimientos: filas };
};

module.exports = {
    registrarRecepcion,
    cambiarBarril,
    conectarBarril,
    desconectarBarril,
    ajustarBarril,
    retirarBarril,
    resumen,
    deposito,
    catalogo,
    movimientos,
    invalidarCache,
    traducirErrorBase,
    CLAVE_CACHE_RESUMEN,
    TIPOS_MOVIMIENTO
};
