/**
 * Módulo "Canillas y barriles" (Luciano Chesani; etapa 4).
 * Cada canilla con su barril conectado y litros. Con barriles.operar: "Cambiar barril" o
 * "Conectar barril" eligiendo de la LISTA del depósito (no se escribe un ID) y "Desconectar".
 * Remediaciones ISO/IEC 25010:
 * - F-05: Sanitización estricta de variables en el DOM con escapeHTML() contra ataques XSS.
 * - F-14: diálogo nativo <dialog> accesible (ver window.ombuStock.dialogo en src/pages/stock.js).
 */

const escapeHTML = (typeof window !== 'undefined' && typeof window.escapeHTML === 'function')
    ? window.escapeHTML
    : (valor) => String(valor ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');

// Las llamadas usan la sesión del usuario (src/api/auth.js). El empleado que opera lo toma
// el servidor del usuario logueado: el cliente no lo envía.
const apiFetch = (ruta, opciones) => window.OmbuAuth.fetch(ruta, opciones);
const puedeOperarBarriles = () => window.OmbuAuth.tienePermiso('barriles.operar');
const litros = (n) => Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 2 });

class DashboardStock {
    async cargarStock() {
        const contenedor = document.getElementById('dashboard-stock-grid');
        const contadorStock = document.getElementById('contador-stock');
        if (contadorStock) contadorStock.textContent = 'Consultando servidor...';
        if (contenedor) {
            contenedor.innerHTML = `
                <div class="muro-loader" role="status">
                    <div class="spinner-cervecero" aria-hidden="true"></div>
                    <p class="loader-texto">Consultando canillas y barriles...</p>
                </div>`;
        }

        try {
            const response = await apiFetch('/canillas');
            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || `Error del servidor (${response.status})`);
            }
            const canillas = await response.json();
            if (!contenedor) return;
            contenedor.innerHTML = '';
            if (contadorStock) {
                const conBarril = canillas.filter((c) => c.id_barril).length;
                contadorStock.textContent = `${canillas.length} canilla${canillas.length === 1 ? '' : 's'} · ${conBarril} con barril`;
            }
            if (canillas.length === 0) {
                contenedor.innerHTML = `
                    <div class="muro-vacio">
                        <div class="vacio-icono">🛢️</div>
                        <h3>No hay canillas registradas en el sistema</h3>
                        <p>Registre canillas desde la sección "Alta de Canilla".</p>
                    </div>`;
                return;
            }
            canillas.forEach((canilla) => contenedor.appendChild(this.tarjeta(canilla)));
        } catch (error) {
            console.error('Error al cargar canillas y barriles:', error);
            if (contadorStock) contadorStock.textContent = 'Sin conexión';
            if (contenedor) {
                contenedor.innerHTML = `
                    <div class="muro-vacio muro-error" role="alert">
                        <div class="error-icono">⚠️</div>
                        <h3>Error al obtener canillas y barriles</h3>
                        <p>${escapeHTML(error.message || 'No se pudo conectar con el servidor.')}</p>
                        <button type="button" class="btn-reintentar" id="btn-reintentar-stock"><span>🔄</span> Reintentar</button>
                    </div>`;
                document.getElementById('btn-reintentar-stock')?.addEventListener('click', () => this.cargarStock());
            }
        }
    }

    tarjeta(canilla) {
        const conBarril = Boolean(canilla.id_barril);
        const litrosTotales = Number(canilla.litros_totales) || 0;
        const litrosRestantes = Number(canilla.litros_restantes) || 0;
        const porcentaje = litrosTotales > 0 ? Math.min(100, Math.max(0, (litrosRestantes / litrosTotales) * 100)) : 0;

        let badgeText = 'SIN BARRIL';
        let badgeClass = 'badge-inactiva';
        let barColor = '#ef4444';
        if (conBarril && litrosRestantes > 0) {
            [badgeText, badgeClass, barColor] = porcentaje > 20
                ? ['ÓPTIMO', 'badge-activa', '#10b981']
                : ['NIVEL BAJO', 'badge-mantenimiento', '#f59e0b'];
        }

        const card = document.createElement('div');
        card.className = 'tarjeta-canilla';
        card.dataset.canilla = canilla.id_canilla;
        card.innerHTML = `
            <div class="tarjeta-header">
                <span class="canilla-numero"><span class="tap-icon">🚰</span> Canilla #${escapeHTML(canilla.numero)}</span>
                <span class="badge ${badgeClass}">${escapeHTML(badgeText)}</span>
            </div>
            <div class="tarjeta-body">
                <h3 class="canilla-estilo">${escapeHTML(conBarril ? canilla.nombre_cerveza : 'Sin barril conectado')}</h3>
                <p class="canilla-estado-texto">Estado de la canilla: <strong>${escapeHTML(canilla.estado)}</strong>${conBarril ? ` · Barril <span class="mono">#${escapeHTML(canilla.id_barril)}</span>` : ''}</p>
                ${conBarril ? `
                <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 0.35rem;">
                    <span style="font-size: 0.85rem; color: var(--text-secondary);">Nivel de barril:</span>
                    <span style="font-size: 0.95rem; font-weight: 700; font-family: monospace;">${escapeHTML(litros(litrosRestantes))} L / ${escapeHTML(litros(litrosTotales))} L</span>
                </div>
                <div class="barra-nivel"><div style="width: ${porcentaje}%; background: ${barColor};"></div></div>
                <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 4px; text-align: right;">${escapeHTML(porcentaje.toFixed(0))}% disponible</div>` : ''}
            </div>
            <div class="tarjeta-footer acciones-canilla">
                <button type="button" class="btn-primary btn-conectar">
                    <span>🔄</span> ${conBarril ? 'Cambiar barril' : 'Conectar barril'}
                </button>
                ${conBarril ? '<button type="button" class="btn-secundario btn-desconectar">Desconectar</button>' : ''}
            </div>`;

        // Solo Admin y Encargado (barriles.operar) ven las acciones; el Cajero consulta.
        if (!puedeOperarBarriles()) {
            card.querySelector('.tarjeta-footer').remove();
            return card;
        }
        card.querySelector('.btn-conectar').addEventListener('click', () => this.cambiarBarril(canilla));
        card.querySelector('.btn-desconectar')?.addEventListener('click', () => this.desconectar(canilla));
        return card;
    }

    async cambiarBarril(canilla) {
        const { dialogo, barrilesEnDeposito, leer, jsonCon } = window.ombuStock;
        let barriles;
        try {
            barriles = await barrilesEnDeposito();
        } catch (err) {
            window.alert(err.message);
            return;
        }
        const conBarril = Boolean(canilla.id_barril);
        const r = await dialogo({
            titulo: `${conBarril ? 'Cambiar' : 'Conectar'} barril · Canilla #${canilla.numero}`,
            texto: conBarril
                ? `Sale el barril #${canilla.id_barril} (${canilla.nombre_cerveza}, ${litros(canilla.litros_restantes)} L): si le quedan litros vuelve al depósito; si no, queda Vacío.`
                : 'Elegí el barril del depósito para conectar en esta canilla.',
            confirmar: conBarril ? 'Cambiar barril' : 'Conectar barril',
            barriles,
            motivo: conBarril ? 'Cambio de barril' : 'Conexión de barril',
            accion: async ({ id_barril: idBarril, motivo }) => leer(await apiFetch(
                `/canillas/${canilla.id_canilla}/cambiar-barril`, jsonCon('POST', { id_barril: Number(idBarril), motivo })))
        });
        if (r) this.cargarStock();
    }

    async desconectar(canilla) {
        const { dialogo, leer, jsonCon } = window.ombuStock;
        const r = await dialogo({
            titulo: `Desconectar barril #${canilla.id_barril} · Canilla #${canilla.numero}`,
            texto: `${canilla.nombre_cerveza}, ${litros(canilla.litros_restantes)} L. Con litros vuelve al depósito (se puede volver a conectar); la canilla queda Sin Stock hasta conectar otro.`,
            confirmar: 'Desconectar',
            motivo: '',
            accion: async ({ motivo }) => leer(await apiFetch(`/barriles/${canilla.id_barril}/desconectar`, jsonCon('POST', { motivo })))
        });
        if (r) this.cargarStock();
    }
}

// Inicializar el módulo y exponerlo para la navegación reactiva
window.dashboardStock = new DashboardStock();
export default DashboardStock;
