/**
 * Ombú - Cervecería de Barrio | Gestor de Comprobantes Digitales PDF
 * Módulo de Lucrecia Sabrina Mencia (ae2/lecturas-nfc) - Día 5
 */

const ComprobanteManager = {
    get API_BASE() {
        return (window.OMBU_CONFIG && window.OMBU_CONFIG.API_BASE) || 'http://localhost:3000/api';
    },

    /**
     * URL absoluta del comprobante. Etapa 3: el servidor solo entrega el PDF con el enlace
     * FIRMADO que devuelve el despacho (comprobante_url, vence en 15 min).
     */
    urlComprobante(urlFirmada) {
        if (!urlFirmada) return null;
        const origen = this.API_BASE.replace(/\/api\/?$/, '');
        return /^https?:\/\//.test(urlFirmada) ? urlFirmada : origen + urlFirmada;
    },

    /**
     * Abre el comprobante PDF oficial emitido por el backend en una nueva pestaña
     * @param {number|string} idDespacho - ID del despacho procesado
     * @param {string} urlFirmada - comprobante_url de la respuesta del despacho
     */
    abrirEnPestana(idDespacho, urlFirmada) {
        const url = this.urlComprobante(urlFirmada);
        if (!idDespacho || !url) {
            console.error('Falta el enlace firmado del comprobante.');
            return;
        }
        window.open(url, '_blank', 'noopener');
    },

    /**
     * Descarga forzada del comprobante PDF en disco del cliente
     * @param {number|string} idDespacho - ID del despacho procesado
     * @param {string} urlFirmada - comprobante_url de la respuesta del despacho
     */
    async descargarArchivo(idDespacho, urlFirmada) {
        const url = this.urlComprobante(urlFirmada);
        if (!idDespacho || !url) return;
        try {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            
            const blob = await response.blob();
            const downloadUrl = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = `ticket-cerveceria-ombu-${idDespacho}.pdf`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.URL.revokeObjectURL(downloadUrl);
        } catch (error) {
            console.error('Error al descargar comprobante PDF:', error);
            // Fallback directo a ventana nueva
            this.abrirEnPestana(idDespacho, urlFirmada);
        }
    }
};

window.ComprobanteManager = ComprobanteManager;
