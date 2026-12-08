const crypto = require('crypto');
const { getComprobanteSecret, COMPROBANTE_TTL_SEG } = require('../config/seguridad');

/**
 * Enlaces firmados del comprobante PDF. El enlace incluye el vencimiento y una firma
 * HMAC-SHA256 de "id.vencimiento": cambiar el id (o el vencimiento) invalida la firma,
 * así que no se puede adivinar el comprobante de otro despacho por id consecutivo.
 * Se usa un enlace y no el JWT porque el cliente abre el PDF con window.open (sin cabeceras).
 */
const calcularFirma = (idDespacho, exp) =>
    crypto.createHmac('sha256', getComprobanteSecret()).update(`${idDespacho}.${exp}`).digest('base64url');

/** Devuelve la URL relativa firmada (válida COMPROBANTE_TTL_SEG segundos). */
const urlFirmada = (idDespacho, ahoraSeg = Math.floor(Date.now() / 1000)) => {
    const exp = ahoraSeg + COMPROBANTE_TTL_SEG;
    return `/api/despachos/${idDespacho}/comprobante?exp=${exp}&firma=${calcularFirma(idDespacho, exp)}`;
};

/** true si la firma corresponde al id y no venció. Comparación en tiempo constante. */
const firmaValida = (idDespacho, exp, firma, ahoraSeg = Math.floor(Date.now() / 1000)) => {
    if (typeof exp !== 'string' || typeof firma !== 'string' || !/^\d{1,12}$/.test(exp)) return false;
    if (Number(exp) < ahoraSeg) return false;
    const esperada = Buffer.from(calcularFirma(String(idDespacho), exp));
    const recibida = Buffer.from(firma);
    return esperada.length === recibida.length && crypto.timingSafeEqual(esperada, recibida);
};

module.exports = { urlFirmada, firmaValida };
