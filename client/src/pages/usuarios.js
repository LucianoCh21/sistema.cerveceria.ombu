/**
 * Ombú · Gestión de usuarios (etapa 3). Permiso: usuarios.gestionar (solo Admin).
 * Listar, crear, cambiar rol, activar/desactivar y resetear contraseña.
 * Cada cambio cierra las sesiones del usuario afectado (lo hace el servidor).
 */
(function () {
    const esc = (v) => (window.escapeHTML ? window.escapeHTML(String(v ?? '')) : String(v ?? ''));
    const el = (id) => document.getElementById(id);
    let roles = [];

    const mostrarMensaje = (texto, tipo) => {
        const caja = el('usuarios-mensaje');
        caja.textContent = texto;
        caja.className = `alerta alerta-${tipo === 'ok' ? 'exito' : 'error'}`;
        caja.hidden = false;
    };

    const pedir = async (ruta, metodo, cuerpo) => {
        const res = await window.OmbuAuth.fetch(ruta, {
            method: metodo,
            headers: { 'Content-Type': 'application/json' },
            body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo)
        });
        const datos = res.status === 204 ? {} : await res.json().catch(() => ({}));
        if (!res.ok && res.status !== 403) mostrarMensaje(datos.error || `Error (${res.status}).`, 'error');
        // 403: el aviso "No tenés permiso" lo muestra la sesión (evento ombu:sin-permiso).
        return res.ok ? datos : null;
    };

    const opcionesRol = (actual) => roles.map((r) =>
        `<option value="${esc(r.nombre)}" ${r.nombre === actual ? 'selected' : ''}>${esc(r.nombre)}</option>`).join('');

    async function cargar() {
        el('usuarios-mensaje').hidden = true;
        const [resRoles, resUsuarios] = await Promise.all([
            window.OmbuAuth.fetch('/roles'),
            window.OmbuAuth.fetch('/usuarios')
        ]);
        if (!resRoles.ok || !resUsuarios.ok) {
            el('usuarios-tabla').innerHTML = '<tr><td colspan="6">No se pudieron cargar los usuarios.</td></tr>';
            return;
        }
        roles = (await resRoles.json()).data || [];
        const usuarios = (await resUsuarios.json()).data || [];
        el('usuario-rol').innerHTML = opcionesRol('Cajero');
        el('roles-permisos').innerHTML = roles.map((r) =>
            `<li><strong>${esc(r.nombre)}</strong>: ${r.permisos.map(esc).join(', ') || 'sin permisos'}</li>`).join('');
        const yo = window.OmbuAuth.usuario();
        el('usuarios-tabla').innerHTML = usuarios.map((u) => {
            const propio = yo && yo.id === u.id_usuario;
            const empleado = u.id_empleado ? `${esc(u.empleado_nombre)} ${esc(u.empleado_apellido)} (#${u.id_empleado})` : '—';
            const bloqueado = u.bloqueado_hasta && new Date(u.bloqueado_hasta) > new Date() ? ' · 🔒 bloqueado' : '';
            return `
                <tr data-id="${u.id_usuario}">
                    <td>${esc(u.nombre)}<br><small class="mono">${esc(u.email)}</small></td>
                    <td><select class="form-input usuario-cambiar-rol" ${propio ? 'disabled' : ''} aria-label="Rol de ${esc(u.nombre)}">${opcionesRol(u.rol)}</select></td>
                    <td>${empleado}</td>
                    <td>${u.activo ? 'Activo' : 'Inactivo'}${bloqueado}</td>
                    <td><small>${u.ultimo_acceso ? esc(new Date(u.ultimo_acceso).toLocaleString('es-AR')) : 'nunca'}</small></td>
                    <td class="acciones">
                        <button type="button" class="btn-secundario usuario-activo" ${propio ? 'disabled' : ''}>${u.activo ? 'Desactivar' : 'Activar'}</button>
                        <button type="button" class="btn-secundario usuario-reset">Resetear contraseña</button>
                    </td>
                </tr>`;
        }).join('') || '<tr><td colspan="6">No hay usuarios.</td></tr>';
    }

    async function crear(evento) {
        evento.preventDefault();
        const form = evento.target;
        const idEmpleado = el('usuario-empleado').value.trim();
        const datos = await pedir('/usuarios', 'POST', {
            nombre: el('usuario-nombre').value.trim(),
            email: el('usuario-email').value.trim(),
            rol: el('usuario-rol').value,
            password: el('usuario-password').value,
            id_empleado: idEmpleado === '' ? null : Number(idEmpleado)
        });
        if (datos) {
            form.reset();
            await cargar();
            mostrarMensaje(`Usuario ${datos.usuario.email} creado (${datos.usuario.rol}).`, 'ok');
        }
    }

    async function accionEnTabla(evento) {
        const fila = evento.target.closest('tr[data-id]');
        if (!fila) return;
        const id = fila.getAttribute('data-id');
        const nombre = fila.querySelector('td').textContent.trim().split('\n')[0];

        if (evento.type === 'change' && evento.target.classList.contains('usuario-cambiar-rol')) {
            const rol = evento.target.value;
            if (!window.confirm(`¿Cambiar el rol de ${nombre} a ${rol}? Se cerrarán sus sesiones.`)) return cargar();
            if (await pedir(`/usuarios/${id}`, 'PATCH', { rol })) {
                await cargar();
                mostrarMensaje(`Rol de ${nombre}: ${rol}. Se cerraron sus sesiones.`, 'ok');
            }
            return;
        }
        if (evento.type !== 'click') return;
        if (evento.target.classList.contains('usuario-activo')) {
            const activar = evento.target.textContent.trim() === 'Activar';
            if (!window.confirm(`¿${activar ? 'Activar' : 'Desactivar'} a ${nombre}?`)) return;
            if (await pedir(`/usuarios/${id}`, 'PATCH', { activo: activar })) {
                await cargar();
                mostrarMensaje(`${nombre} quedó ${activar ? 'activo' : 'inactivo'}.`, 'ok');
            }
        } else if (evento.target.classList.contains('usuario-reset')) {
            const password = window.prompt(`Nueva contraseña para ${nombre} (mínimo 8 caracteres):`);
            if (!password) return;
            if (await pedir(`/usuarios/${id}/reset-password`, 'POST', { password })) {
                await cargar();
                mostrarMensaje(`Contraseña de ${nombre} actualizada; se cerraron sus sesiones.`, 'ok');
            }
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        el('form-usuario')?.addEventListener('submit', crear);
        el('usuarios-tabla')?.addEventListener('click', accionEnTabla);
        el('usuarios-tabla')?.addEventListener('change', accionEnTabla);
    });

    window.paginaUsuarios = { activar: cargar };
})();
