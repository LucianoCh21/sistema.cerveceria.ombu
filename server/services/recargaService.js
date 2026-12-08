const { withTransaction } = require('../config/db');
const tarjetaRepo = require('../repositories/tarjetaRepo');

const error = (status, codigo, mensaje) => Object.assign(new Error(mensaje), { status, codigo });

const MONTO_MAXIMO = 100000;
// Los mismos valores que el CHECK ck_recarga_medio_pago.
const MEDIOS_DE_PAGO = ['Efectivo', 'Débito', 'Crédito', 'Transferencia', 'Billetera Virtual'];

/** Valida el monto en el servidor: número positivo, hasta 2 decimales y con tope. Devuelve Number. */
const validarMonto = (monto) => {
    const texto = typeof monto === 'number' ? String(monto) : monto;
    if (typeof texto !== 'string' || !/^\d{1,9}(\.\d{1,2})?$/.test(texto.trim())) {
        throw error(400, 'MONTO_INVALIDO', 'El monto debe ser un número positivo con hasta 2 decimales.');
    }
    const valor = Number(texto);
    if (!(valor > 0)) throw error(400, 'MONTO_INVALIDO', 'El monto debe ser mayor que cero.');
    if (valor > MONTO_MAXIMO) throw error(400, 'MONTO_EXCEDIDO', `El monto máximo por recarga es $${MONTO_MAXIMO}.`);
    return valor;
};

/**
 * Recarga de saldo. Registra el empleado vinculado al usuario que cobró.
 * Transacción: bloquea la tarjeta, acredita el saldo e inserta la recarga; si algo falla, no queda nada.
 */
const recargar = async ({ idTarjeta, monto, medioPago, usuario }) => {
    if (typeof idTarjeta !== 'string' || !idTarjeta.trim() || idTarjeta.length > 32) {
        throw error(400, 'TARJETA_INVALIDA', 'El identificador de la tarjeta no es válido.');
    }
    const montoValidado = validarMonto(monto);
    if (!MEDIOS_DE_PAGO.includes(medioPago)) {
        throw error(400, 'MEDIO_PAGO_INVALIDO', `Medio de pago inválido. Valores permitidos: ${MEDIOS_DE_PAGO.join(', ')}.`);
    }
    if (!usuario.id_empleado) {
        throw error(409, 'USUARIO_SIN_EMPLEADO', 'Tu usuario no está vinculado a un empleado: no puede registrar cobros.');
    }

    return withTransaction(async (client) => {
        const tarjeta = await tarjetaRepo.findParaRecarga(client, idTarjeta.trim());
        if (!tarjeta) throw error(404, 'TARJETA_NO_ENCONTRADA', 'La tarjeta no existe.');
        if (tarjeta.estado !== 'Activa') throw error(409, 'TARJETA_INACTIVA', `La tarjeta está ${tarjeta.estado}: no se puede recargar.`);

        const actualizada = await tarjetaRepo.acreditarSaldo(client, tarjeta.id_tarjeta, montoValidado);
        const recarga = await tarjetaRepo.insertarRecarga(client, {
            idTarjeta: tarjeta.id_tarjeta, idEmpleado: usuario.id_empleado, monto: montoValidado, medioPago
        });
        return {
            id_recarga: recarga.id_recarga,
            id_tarjeta: tarjeta.id_tarjeta,
            monto: montoValidado,
            medio_pago: medioPago,
            saldo_anterior: Number(tarjeta.saldo_actual),
            saldo_actual: Number(actualizada.saldo_actual),
            id_empleado: usuario.id_empleado,
            fecha_hora: recarga.fecha_hora
        };
    }).catch((err) => {
        // Saldo fuera del rango de numeric(10,2) o un CHECK de la base.
        if (err.code === '22003' || err.code === '23514') throw error(409, 'RECARGA_RECHAZADA', 'La base rechazó la recarga (saldo fuera de rango).');
        throw err;
    });
};

module.exports = { recargar, validarMonto, MEDIOS_DE_PAGO, MONTO_MAXIMO };
