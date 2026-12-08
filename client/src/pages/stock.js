/**
 * Ombú · Módulo de stock en el panel (etapa 4).
 * - Depósito: barriles En depósito, recepción (stock.recepcionar), ajuste y retiro (stock.ajustar).
 * - Stock por cerveza: resumen de vw_stock_cervezas con la alerta resaltada.
 * - Movimientos: historial con filtros y paginado.
 * - window.ombuStock.dialogo(): confirmación con motivo (la usa también dashboardStock.js).
 * Lo que el usuario no puede hacer no se muestra; el servidor igual valida cada pedido.
 */
(function () {
    const esc = (v) => (window.escapeHTML ? window.escapeHTML(String(v ?? '')) : String(v ?? ''));
    const el = (id) => document.getElementById(id);
    const api = (ruta, opciones) => window.OmbuAuth.fetch(ruta, opciones);
    const puede = (permiso) => window.OmbuAuth.tienePermiso(permiso);
    const litros = (n) => Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fechaHora = (f) => (f ? new Date(f).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' }) : '');

    const mensaje = (id, texto, tipo = 'error') => {
        const caja = el(id);
        if (!caja) return;
        caja.textContent = texto || '';
        caja.className = `alerta alerta-${tipo === 'ok' ? 'exito' : tipo === 'info' ? 'info' : 'error'}`;
        caja.hidden = !texto;
    };

    const jsonCon = (metodo, cuerpo) => ({
        method: metodo,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cuerpo)
    });

    /** Lee la respuesta; si no es ok, lanza un Error con el mensaje del servidor. */
    const leer = async (res) => {
        const datos = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(datos.error || `Error del servidor (${res.status})`);
        return datos;
    };

    // -----------------------------------------------------------------
    // Diálogo de confirmación con motivo (y, según el caso, barril o litros)
    // -----------------------------------------------------------------
    /**
     * Abre el diálogo y espera la confirmación. `accion(valores)` hace el pedido: si lanza,
     * el error se muestra en el diálogo y sigue abierto. Devuelve el resultado o null si se canceló.
     */
    function dialogo({ titulo, texto, confirmar = 'Confirmar', peligro = false, barriles = null, litrosIniciales = null, motivo = '', accion }) {
        const d = el('dialogo-stock');
        el('dialogo-stock-titulo').textContent = titulo;
        el('dialogo-stock-texto').textContent = texto || '';
        el('dialogo-stock-confirmar').textContent = confirmar;
        el('dialogo-stock-confirmar').classList.toggle('btn-peligro', peligro);
        el('dialogo-stock-grupo-barril').hidden = !barriles;
        if (barriles) {
            el('dialogo-stock-barril').innerHTML = barriles.length
                ? barriles.map((b) => `<option value="${esc(b.id_barril)}">#${esc(b.id_barril)} · ${esc(b.cerveza)} · ${esc(litros(b.litros_restantes))} L</option>`).join('')
                : '<option value="">No hay barriles en depósito</option>';
        }
        el('dialogo-stock-grupo-litros').hidden = litrosIniciales === null;
        el('dialogo-stock-litros').value = litrosIniciales === null ? '' : String(litrosIniciales);
        el('dialogo-stock-motivo').value = motivo;
        el('dialogo-stock-error').hidden = true;

        return new Promise((resolver) => {
            const form = el('form-dialogo-stock');
            const cancelar = el('dialogo-stock-cancelar');
            const cerrar = (valor) => {
                form.removeEventListener('submit', alEnviar);
                cancelar.removeEventListener('click', alCancelar);
                d.removeEventListener('cancel', alCancelar);
                if (d.open) d.close();
                resolver(valor);
            };
            const alCancelar = (e) => { e.preventDefault(); cerrar(null); };
            const alEnviar = async (e) => {
                e.preventDefault();
                const valores = {
                    id_barril: barriles ? el('dialogo-stock-barril').value : undefined,
                    litros: litrosIniciales === null ? undefined : el('dialogo-stock-litros').value.trim().replace(',', '.'),
                    motivo: el('dialogo-stock-motivo').value.trim()
                };
                const error = el('dialogo-stock-error');
                if (barriles && !valores.id_barril) { error.textContent = 'Elegí un barril.'; error.hidden = false; return; }
                if (!valores.motivo) { error.textContent = 'Indicá el motivo.'; error.hidden = false; return; }
                const boton = el('dialogo-stock-confirmar');
                boton.disabled = true;
                try {
                    cerrar(await accion(valores));
                } catch (err) {
                    error.textContent = err.message;
                    error.hidden = false;
                } finally {
                    boton.disabled = false;
                }
            };
            form.addEventListener('submit', alEnviar);
            cancelar.addEventListener('click', alCancelar);
            d.addEventListener('cancel', alCancelar);
            d.showModal();
            (barriles ? el('dialogo-stock-barril') : el('dialogo-stock-motivo')).focus();
        });
    }

    const barrilesEnDeposito = async () => (await leer(await api('/stock/deposito'))).data || [];

    // -----------------------------------------------------------------
    // Depósito
    // -----------------------------------------------------------------
    async function deposito() {
        const tabla = el('deposito-tabla');
        mensaje('deposito-mensaje', '');
        tabla.innerHTML = '<tr><td colspan="6">Consultando depósito...</td></tr>';
        try {
            const data = await barrilesEnDeposito();
            el('contador-deposito').textContent = `${data.length} barril${data.length === 1 ? '' : 'es'}`;
            const operar = puede('stock.ajustar');
            tabla.innerHTML = data.length ? data.map((b) => `
                <tr data-id="${esc(b.id_barril)}">
                    <td class="mono">#${esc(b.id_barril)}</td>
                    <td>${esc(b.cerveza)} <small>(${esc(b.estilo)})</small></td>
                    <td class="num">${esc(litros(b.litros_restantes))} / ${esc(litros(b.litros_totales))}</td>
                    <td>${b.numero_remito ? `${esc(b.proveedor)} · ${esc(b.numero_remito)}` : '<small>Saldo inicial</small>'}</td>
                    <td>${esc(b.lote_proveedor || '')}</td>
                    <td class="acciones">${operar ? `
                        <button type="button" class="btn-secundario" data-accion="ajustar">Ajustar</button>
                        <button type="button" class="btn-secundario btn-peligro" data-accion="retirar">Retirar</button>` : ''}</td>
                </tr>`).join('') : '<tr><td colspan="6">No hay barriles en depósito.</td></tr>';
            tabla.querySelectorAll('button[data-accion]').forEach((boton) => {
                const id = boton.closest('tr').dataset.id;
                const barril = data.find((b) => String(b.id_barril) === id);
                boton.addEventListener('click', () => (boton.dataset.accion === 'ajustar' ? ajustar(barril) : retirar(barril)));
            });
        } catch (err) {
            tabla.innerHTML = '';
            mensaje('deposito-mensaje', err.message);
        }
    }

    async function ajustar(barril) {
        const r = await dialogo({
            titulo: `Ajustar barril #${barril.id_barril}`,
            texto: `${barril.cerveza}: hoy figura con ${litros(barril.litros_restantes)} L de ${litros(barril.litros_totales)} L. Si queda en 0, pasa a Vacío. Queda registrado con tu usuario.`,
            confirmar: 'Confirmar ajuste',
            litrosIniciales: barril.litros_restantes,
            accion: async ({ litros: l, motivo }) => leer(await api(`/barriles/${barril.id_barril}/ajuste`, jsonCon('POST', { litros: l, motivo })))
        });
        if (r) {
            await deposito();
            mensaje('deposito-mensaje', `Barril #${barril.id_barril} ajustado: ${litros(r.ajuste.litros_antes)} → ${litros(r.ajuste.litros_despues)} L.`, 'ok');
        }
    }

    async function retirar(barril) {
        const r = await dialogo({
            titulo: `Retirar barril #${barril.id_barril}`,
            texto: `${barril.cerveza} con ${litros(barril.litros_restantes)} L. El barril queda Retirado y no se puede volver a conectar. ¿Confirmás la baja?`,
            confirmar: 'Retirar barril',
            peligro: true,
            accion: async ({ motivo }) => leer(await api(`/barriles/${barril.id_barril}`, jsonCon('DELETE', { motivo })))
        });
        if (r) {
            await deposito();
            mensaje('deposito-mensaje', `Barril #${barril.id_barril} retirado (${r.retiro.estado_nuevo}).`, 'ok');
        }
    }

    // ---- Recepción ----
    let catalogo = [];

    const cervezasDelProveedor = () => {
        const p = catalogo.find((x) => String(x.id_proveedor) === el('recepcion-proveedor').value);
        return p ? p.cervezas : [];
    };

    function filaBarril() {
        const tr = document.createElement('tr');
        const opciones = cervezasDelProveedor().map((c) => `<option value="${esc(c.id_cerveza)}">${esc(c.nombre)}</option>`).join('');
        tr.innerHTML = `
            <td><select class="form-input rec-cerveza" aria-label="Cerveza">${opciones}</select></td>
            <td class="num"><input type="text" class="form-input rec-litros" inputmode="decimal" value="50" aria-label="Litros" size="6"></td>
            <td><input type="text" class="form-input rec-lote" maxlength="60" aria-label="Lote"></td>
            <td><button type="button" class="btn-secundario rec-quitar" aria-label="Quitar barril">✕</button></td>`;
        tr.querySelector('.rec-quitar').addEventListener('click', () => {
            if (el('recepcion-barriles').children.length > 1) tr.remove();
        });
        el('recepcion-barriles').appendChild(tr);
    }

    function reiniciarFilas() {
        el('recepcion-barriles').innerHTML = '';
        filaBarril();
    }

    async function abrirRecepcion() {
        mensaje('recepcion-mensaje', '');
        try {
            catalogo = (await leer(await api('/stock/catalogo'))).data || [];
        } catch (err) {
            mensaje('deposito-mensaje', err.message);
            return;
        }
        el('recepcion-proveedor').innerHTML = catalogo
            .filter((p) => p.cervezas.length)
            .map((p) => `<option value="${esc(p.id_proveedor)}">${esc(p.proveedor)}</option>`).join('');
        el('form-recepcion').reset();
        reiniciarFilas();
        el('panel-recepcion').hidden = false;
        el('recepcion-remito').focus();
    }

    async function enviarRecepcion(e) {
        e.preventDefault();
        const barriles = [...el('recepcion-barriles').querySelectorAll('tr')].map((tr) => ({
            id_cerveza: tr.querySelector('.rec-cerveza').value,
            litros: tr.querySelector('.rec-litros').value.trim().replace(',', '.'),
            lote: tr.querySelector('.rec-lote').value.trim() || undefined
        }));
        const cuerpo = {
            id_proveedor: el('recepcion-proveedor').value,
            numero_remito: el('recepcion-remito').value.trim(),
            observaciones: el('recepcion-observaciones').value.trim() || undefined,
            barriles
        };
        if (!cuerpo.numero_remito) return mensaje('recepcion-mensaje', 'Indicá el número de remito.');
        if (barriles.some((b) => !b.id_cerveza || !b.litros)) return mensaje('recepcion-mensaje', 'Completá cerveza y litros de cada barril.');
        const boton = el('recepcion-boton');
        boton.disabled = true;
        try {
            const { recepcion } = await leer(await api('/stock/recepciones', jsonCon('POST', cuerpo)));
            el('panel-recepcion').hidden = true;
            await deposito();
            mensaje('deposito-mensaje', `Recepción #${recepcion.id_recepcion} registrada: ${recepcion.barriles.length} barril(es) en depósito (${recepcion.barriles.map((b) => '#' + b.id_barril).join(', ')}).`, 'ok');
        } catch (err) {
            mensaje('recepcion-mensaje', err.message);
        } finally {
            boton.disabled = false;
        }
    }

    // -----------------------------------------------------------------
    // Stock por cerveza
    // -----------------------------------------------------------------
    const CLASE_ALERTA = { 'SIN STOCK': 'badge-inactiva', 'STOCK BAJO': 'badge-mantenimiento', DISPONIBLE: 'badge-activa' };
    const FILA_ALERTA = { 'SIN STOCK': 'fila-sin-stock', 'STOCK BAJO': 'fila-stock-bajo' };

    async function resumen() {
        const tabla = el('resumen-tabla');
        tabla.innerHTML = '<tr><td colspan="8">Consultando stock...</td></tr>';
        try {
            const { data = [], origen } = await leer(await api('/stock/resumen'));
            el('resumen-origen').textContent = origen === 'redis-cache' ? 'Desde caché (hasta 60 s)' : 'Actualizado';
            tabla.innerHTML = data.map((c) => `
                <tr class="${FILA_ALERTA[c.alerta_stock] || ''}">
                    <td><strong>${esc(c.cerveza)}</strong></td>
                    <td>${esc(c.estilo)}</td>
                    <td class="num">${esc(litros(c.litros_en_deposito))}</td>
                    <td class="num">${esc(litros(c.litros_conectados))}</td>
                    <td class="num"><strong>${esc(litros(c.litros_disponibles))}</strong></td>
                    <td class="num">${esc(litros(c.stock_minimo_litros))}</td>
                    <td class="num">${esc(c.barriles_en_deposito)} / ${esc(c.barriles_conectados)}</td>
                    <td><span class="badge ${CLASE_ALERTA[c.alerta_stock] || ''}">${esc(c.alerta_stock)}</span></td>
                </tr>`).join('') || '<tr><td colspan="8">No hay cervezas.</td></tr>';
        } catch (err) {
            tabla.innerHTML = `<tr><td colspan="8">${esc(err.message)}</td></tr>`;
        }
    }

    // -----------------------------------------------------------------
    // Movimientos
    // -----------------------------------------------------------------
    let pagina = 1;
    let cervezasCargadas = false;

    async function cargarCervezasFiltro() {
        if (cervezasCargadas) return;
        try {
            const { data = [] } = await leer(await api('/stock/resumen'));
            el('mov-cerveza').insertAdjacentHTML('beforeend',
                data.map((c) => `<option value="${esc(c.id_cerveza)}">${esc(c.cerveza)}</option>`).join(''));
            cervezasCargadas = true;
        } catch (_) { /* el filtro de cerveza queda en "Todas" */ }
    }

    async function movimientos(nuevaPagina = 1) {
        pagina = nuevaPagina;
        cargarCervezasFiltro();
        const tabla = el('movimientos-tabla');
        mensaje('movimientos-mensaje', '');
        const filtros = {
            desde: el('mov-desde').value, hasta: el('mov-hasta').value, id_cerveza: el('mov-cerveza').value,
            tipo: el('mov-tipo').value, id_barril: el('mov-barril').value, pagina: String(pagina), por_pagina: '25'
        };
        const qs = new URLSearchParams(Object.entries(filtros).filter(([, v]) => v)).toString();
        tabla.innerHTML = '<tr><td colspan="10">Consultando movimientos...</td></tr>';
        try {
            const r = await leer(await api(`/stock/movimientos?${qs}`));
            el('movimientos-total').textContent = `${r.total} movimiento${r.total === 1 ? '' : 's'}`;
            el('mov-pagina').textContent = r.total ? `Página ${r.pagina} de ${r.paginas}` : '';
            el('mov-anterior').disabled = r.pagina <= 1;
            el('mov-siguiente').disabled = r.pagina >= r.paginas;
            tabla.innerHTML = r.movimientos.map((m) => `
                <tr>
                    <td>${esc(fechaHora(m.fecha_hora))}</td>
                    <td><span class="tipo-mov tipo-${esc(m.tipo_movimiento)}">${esc(m.tipo_movimiento)}</span></td>
                    <td class="mono">#${esc(m.id_barril)}</td>
                    <td>${esc(m.cerveza)}</td>
                    <td class="num">${esc(litros(m.litros_antes))}</td>
                    <td class="num">${esc(litros(m.litros_despues))}</td>
                    <td class="num ${m.delta_litros < 0 ? 'delta-neg' : m.delta_litros > 0 ? 'delta-pos' : ''}">${esc(litros(m.delta_litros))}</td>
                    <td>${m.numero_canilla ? `#${esc(m.numero_canilla)}` : ''}</td>
                    <td>${esc(m.usuario || '')}${m.usuario && m.empleado ? ' · ' : ''}${esc(m.empleado || '')}</td>
                    <td><small>${esc(m.motivo)}</small></td>
                </tr>`).join('') || '<tr><td colspan="10">No hay movimientos con esos filtros.</td></tr>';
        } catch (err) {
            tabla.innerHTML = '';
            mensaje('movimientos-mensaje', err.message);
        }
    }

    // -----------------------------------------------------------------
    // Eventos
    // -----------------------------------------------------------------
    document.addEventListener('DOMContentLoaded', () => {
        el('btn-abrir-recepcion')?.addEventListener('click', abrirRecepcion);
        el('btn-cancelar-recepcion')?.addEventListener('click', () => { el('panel-recepcion').hidden = true; });
        el('btn-agregar-barril')?.addEventListener('click', filaBarril);
        el('recepcion-proveedor')?.addEventListener('change', reiniciarFilas);
        el('form-recepcion')?.addEventListener('submit', enviarRecepcion);
        el('form-movimientos')?.addEventListener('submit', (e) => { e.preventDefault(); movimientos(1); });
        el('mov-limpiar')?.addEventListener('click', () => { el('form-movimientos').reset(); movimientos(1); });
        el('mov-anterior')?.addEventListener('click', () => movimientos(pagina - 1));
        el('mov-siguiente')?.addEventListener('click', () => movimientos(pagina + 1));
    });

    window.ombuStock = { dialogo, barrilesEnDeposito, leer, jsonCon };
    window.paginaStock = { deposito, resumen, movimientos: () => movimientos(1) };
})();
