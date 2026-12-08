/**
 * Ombú · Recarga de saldo (etapa 3). Permiso: tarjetas.recargar (Cajero, Encargado y Admin).
 * El monto se valida también en el servidor; acá solo se ayuda al usuario a cargarlo bien.
 */
(function () {
    const esc = (v) => (window.escapeHTML ? window.escapeHTML(String(v ?? '')) : String(v ?? ''));
    const moneda = (n) => '$' + Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const el = (id) => document.getElementById(id);

    const mostrarMensaje = (texto, tipo) => {
        const caja = el('recarga-mensaje');
        caja.textContent = texto;
        caja.className = `alerta alerta-${tipo === 'ok' ? 'exito' : 'error'}`;
        caja.hidden = false;
    };

    async function cargarTarjetas() {
        const tabla = el('recargas-tarjetas');
        const select = el('recarga-tarjeta');
        tabla.innerHTML = '<tr><td colspan="4">Consultando tarjetas...</td></tr>';
        const res = await window.OmbuAuth.fetch('/nfc/tarjetas');
        if (!res.ok) {
            tabla.innerHTML = '<tr><td colspan="4">No se pudieron cargar las tarjetas.</td></tr>';
            return;
        }
        const { data = [] } = await res.json();
        const elegida = select.value;
        select.innerHTML = '<option value="">Elegí una tarjeta…</option>' + data.map((t) =>
            `<option value="${esc(t.uid)}">${esc(t.uid)} · ${esc(t.titular)} (${esc(moneda(t.saldo))})</option>`).join('');
        if (elegida) select.value = elegida;
        tabla.innerHTML = data.length
            ? data.map((t) => `
                <tr>
                    <td class="mono">${esc(t.uid)}</td>
                    <td>${esc(t.titular)}</td>
                    <td>${esc(t.estado)}</td>
                    <td class="num">${esc(moneda(t.saldo))}</td>
                </tr>`).join('')
            : '<tr><td colspan="4">No hay tarjetas registradas.</td></tr>';
    }

    async function recargar(evento) {
        evento.preventDefault();
        el('recarga-mensaje').hidden = true;
        const idTarjeta = el('recarga-tarjeta').value;
        const monto = el('recarga-monto').value.trim();
        const medioPago = el('recarga-medio').value;
        if (!idTarjeta) return mostrarMensaje('Elegí una tarjeta.', 'error');
        if (!/^\d{1,9}([.,]\d{1,2})?$/.test(monto) || Number(monto.replace(',', '.')) <= 0) {
            return mostrarMensaje('Ingresá un monto positivo, con hasta 2 decimales.', 'error');
        }
        const boton = el('recarga-boton');
        boton.disabled = true;
        try {
            const res = await window.OmbuAuth.fetch(`/tarjetas/${encodeURIComponent(idTarjeta)}/recargas`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ monto: monto.replace(',', '.'), medio_pago: medioPago })
            });
            const datos = await res.json().catch(() => ({}));
            if (!res.ok) {
                if (res.status !== 403) mostrarMensaje(datos.error || `No se pudo recargar (${res.status}).`, 'error');
                return;
            }
            const r = datos.recarga;
            mostrarMensaje(`Recarga #${r.id_recarga} registrada: ${moneda(r.monto)} (${r.medio_pago}). Saldo: ${moneda(r.saldo_anterior)} → ${moneda(r.saldo_actual)}.`, 'ok');
            el('recarga-monto').value = '';
            await cargarTarjetas();
        } catch (error) {
            mostrarMensaje('Error de conexión con el servidor.', 'error');
        } finally {
            boton.disabled = false;
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        el('form-recarga')?.addEventListener('submit', recargar);
    });

    window.paginaRecargas = { activar: cargarTarjetas };
})();
