/**
 * Respuesta uniforme para errores de negocio ({ status, codigo }) y errores inesperados (500 con traceId).
 */
const responderError = (res, error, contexto) => {
    if ((error.status && error.status < 500) || error.status === 503) {
        return res.status(error.status).json({ ok: false, error: error.message, codigo: error.codigo || 'ERROR' });
    }
    const traceId = Date.now().toString(36);
    console.error(`[${traceId}] [${contexto}]`, error);
    return res.status(500).json({ ok: false, error: 'Error interno del servidor.', codigo: 'ERROR_INTERNO', traceId });
};

module.exports = { responderError };
