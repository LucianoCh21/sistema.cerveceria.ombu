const { withTransaction } = require('../config/db');
const { getNfcSession, setIdempotencyResult, reservarIdempotencia, liberarIdempotencia, consumirNfcSession } = require('../config/redis');
const tarjetaRepo = require('../repositories/tarjetaRepo');
const despachoRepo = require('../repositories/despachoRepo');
const { urlFirmada } = require('./comprobanteFirma');

/**
 * Servicio de Negocio de Despachos y Cobros Transaccionales
 */
class DespachoService {
    async procesarDespacho({ idempotencyKey, idTarjeta, idCanilla, idFormato, idUsuario = null }) {
        if (!idempotencyKey) {
            const err = new Error("La cabecera 'Idempotency-Key' es obligatoria para garantizar la integridad del cobro.");
            err.codigo = "MISSING_IDEMPOTENCY_KEY";
            err.status = 400;
            throw err;
        }

        if (!idTarjeta || idCanilla === undefined) {
            const err = new Error("Faltan datos obligatorios para registrar el despacho (id_tarjeta/uid_tarjeta, id_canilla).");
            err.codigo = "MISSING_PARAMETERS";
            err.status = 400;
            throw err;
        }

        const formatoId = Number(idFormato);
        if (!Number.isInteger(formatoId) || formatoId <= 0) {
            const err = new Error("Seleccioná un formato de servicio válido.");
            err.codigo = "INVALID_FORMAT";
            err.status = 400;
            throw err;
        }

        // 1. Reserva atómica de la Idempotency-Key (Padlet 1): SET NX EX 30.
        // Antes era GET ... SET al final, y dos solicitudes simultáneas podían cobrar ambas.
        let reserva;
        try {
            reserva = await reservarIdempotencia(idempotencyKey, 30);
        } catch (redisErr) {
            const err = new Error("No pudimos verificar la operación en este momento. Intentá de nuevo en unos segundos.");
            err.codigo = "IDEMPOTENCY_UNAVAILABLE";
            err.status = 503;
            throw err;
        }

        if (reserva.resultado) {
            console.log(`[Idempotencia] Solicitud repetida detectada (${idempotencyKey}). Retornando respuesta previa.`);
            return {
                ...reserva.resultado,
                idempotencia_aplicada: true
            };
        }

        if (reserva.enProceso) {
            const err = new Error("Este servido ya se está procesando. Esperá la confirmación.");
            err.codigo = "IDEMPOTENCY_IN_PROGRESS";
            err.status = 409;
            throw err;
        }

        let confirmado = false;
        try {
            return await this.cobrarConSesion({ idempotencyKey, idTarjeta, idCanilla, formatoId, idUsuario, alConfirmar: () => { confirmado = true; } });
        } catch (err) {
            // Si no llegó al commit no hubo cobro: se libera la clave para permitir reintentar.
            if (!confirmado) await liberarIdempotencia(idempotencyKey);
            throw err;
        }
    }

    /**
     * Valida y consume la sesión NFC y ejecuta la transacción de cobro.
     * Sólo se invoca con la Idempotency-Key ya reservada por procesarDespacho.
     */
    async cobrarConSesion({ idempotencyKey, idTarjeta, idCanilla, formatoId, alConfirmar, idUsuario = null }) {
        // 2. Validación de Sesión Efímera en Redis (Control de TTL 45s y Canilla)
        const sesion = await getNfcSession(idTarjeta);
        if (!sesion) {
            const err = new Error("La sesión del grifo ha expirado (TTL de 45 segundos agotado) o la tarjeta no fue aproximada al lector.");
            err.codigo = "SESSION_EXPIRED";
            err.status = 403;
            throw err;
        }

        if (Number(sesion.id_canilla) !== Number(idCanilla)) {
            const err = new Error("La tarjeta fue habilitada en otra canilla. Volvé a apoyarla en esta.");
            err.codigo = "SESSION_TAP_MISMATCH";
            err.status = 403;
            throw err;
        }

        // 2b. Consumo atómico de la sesión (Padlet 1): GETDEL. Un tap habilita UN solo servido,
        // aunque lleguen dos solicitudes con claves distintas dentro de los 45 s.
        let sesionConsumida;
        try {
            sesionConsumida = await consumirNfcSession(idTarjeta);
        } catch (redisErr) {
            const err = new Error("No pudimos habilitar el grifo en este momento. Intentá de nuevo en unos segundos.");
            err.codigo = "SESSION_UNAVAILABLE";
            err.status = 503;
            throw err;
        }
        if (!sesionConsumida) {
            const err = new Error("La sesión del grifo ya fue utilizada o expiró. Volvé a apoyar la tarjeta.");
            err.codigo = "SESSION_ALREADY_USED";
            err.status = 403;
            throw err;
        }

        // 3. Transacción de cobro (READ COMMITTED). withTransaction hace ROLLBACK ante
        // cualquier error lanzado acá adentro, incluidos los rechazos de negocio.
        const { barrilActivo, formatoNombre, mlServidos, precioCobrado, volumenLitros, tarjetaActualizada, despachoInsertado } =
            await withTransaction(async (client) => {
                // 3a. Validar canilla y barril conectado (FOR UPDATE: bloquea el barril hasta el commit)
                const barrilActivo = await despachoRepo.getBarrilActivoPorCanilla(client, idCanilla);
                if (!barrilActivo) {
                    const err = new Error("La canilla seleccionada no cuenta con un barril conectado activamente o se encuentra cerrada.");
                    err.codigo = "NO_ACTIVE_BARREL";
                    err.status = 409;
                    throw err;
                }

                // 4. Obtener precio vigente y volumen
                const datosPrecio = await despachoRepo.getPrecioYFormatoVigente(client, barrilActivo.id_cerveza, formatoId);
                if (!datosPrecio) {
                    const err = new Error("Este formato no tiene precio vigente para la cerveza servida.");
                    err.codigo = "PRICE_NOT_FOUND";
                    err.status = 409;
                    throw err;
                }

                const { nombre: formatoNombre, mililitros: mlServidos, precio } = datosPrecio;
                const precioCobrado = Number(precio);
                const volumenLitros = Number(mlServidos) / 1000.0;

                if (Number(barrilActivo.litros_restantes) < volumenLitros) {
                    const err = new Error("Stock insuficiente en el barril conectado para servir el volumen solicitado.");
                    err.codigo = "INSUFFICIENT_STOCK";
                    err.status = 409;
                    throw err;
                }

                // 5. Débito atómico en tarjeta
                const tarjetaActualizada = await tarjetaRepo.debitarSaldo(client, idTarjeta, precioCobrado);
                if (!tarjetaActualizada) {
                    const err = new Error("Saldo insuficiente en la tarjeta o tarjeta inhabilitada al momento de debitar.");
                    err.codigo = "INSUFFICIENT_FUNDS";
                    err.status = 402;
                    throw err;
                }

                // 6. Insertar registro en tabla despacho (antes de descontar: el movimiento
                // de stock necesita el id_despacho)
                const despachoInsertado = await despachoRepo.insertarDespacho(client, {
                    idTarjeta: tarjetaActualizada.id_tarjeta,
                    idCanilla: Number(idCanilla),
                    idBarril: barrilActivo.id_barril,
                    idFormato: formatoId,
                    mlServidos,
                    precioCobrado
                });

                // 7. Contexto de stock + descuento de litros: el trigger registra el movimiento
                // como 'Despacho' con su id_despacho y canilla.
                await despachoRepo.marcarContextoStockDespacho(client, idCanilla, despachoInsertado.id_despacho, idUsuario);
                await despachoRepo.descontarLitrosBarril(client, barrilActivo.id_barril, volumenLitros);

                // 8. Construir evento y guardar en eventooutbox (F-07)
                const eventoPayload = {
                    eventId: `evt-${Date.now()}-${despachoInsertado.id_despacho}`,
                    eventType: "DespachoRealizado",
                    occurredAt: despachoInsertado.fecha_hora.toISOString(),
                    version: "1.0",
                    idempotencyKey: idempotencyKey,
                    producer: "modulo-nfc-despachos",
                    data: {
                        idDespacho: despachoInsertado.id_despacho,
                        idCanilla: Number(idCanilla),
                        idBarril: barrilActivo.id_barril,
                        idFormato: formatoId,
                        volumenLitros: volumenLitros,
                        mililitros: mlServidos,
                        formato: formatoNombre,
                        importeDebitado: precioCobrado,
                        idTarjeta: tarjetaActualizada.id_tarjeta,
                        idCliente: tarjetaActualizada.id_cliente || null
                    }
                };

                await despachoRepo.insertarOutbox(client, 'DespachoRealizado', eventoPayload);

                return { barrilActivo, formatoNombre, mlServidos, precioCobrado, volumenLitros, tarjetaActualizada, despachoInsertado };
            });

        // 9. Transacción confirmada (la sesión ya se consumió con GETDEL en el paso 2b)
        alConfirmar();

        // 11. Armar respuesta
        const clienteNombre = sesion?.cliente_nombre || (tarjetaActualizada.id_cliente ? 'Cliente Ombú' : 'Consumidor Final');

        const responseData = {
            ok: true,
            id_despacho: despachoInsertado.id_despacho,
            id_canilla: Number(idCanilla),
            id_barril: barrilActivo.id_barril,
            cerveza: barrilActivo.nombre_cerveza || 'Cerveza Ombú',
            cliente: clienteNombre,
            cliente_nombre: clienteNombre,
            id_formato: formatoId,
            formato: formatoNombre,
            volumen_litros: volumenLitros,
            mililitros_servidos: mlServidos,
            importe: precioCobrado,
            importe_cobrado: precioCobrado,
            importe_debitado: precioCobrado,
            precio_cobrado: precioCobrado,
            saldo_restante: Number(tarjetaActualizada.saldo_actual),
            // Enlace firmado que vence en 15 min (no se puede adivinar por id consecutivo)
            comprobante_url: urlFirmada(despachoInsertado.id_despacho),
            evento_outbox_registrado: true,
            fecha_hora: despachoInsertado.fecha_hora
        };

        // 12. Guardar resultado de idempotencia en Redis
        await setIdempotencyResult(idempotencyKey, responseData, 300);

        return responseData;
    }

    async getDespachoDetalle(idDespacho) {
        return despachoRepo.findDespachoById(idDespacho);
    }
}

module.exports = new DespachoService();
