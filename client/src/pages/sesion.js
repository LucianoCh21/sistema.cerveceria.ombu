/**
 * Ombú · Pantalla de login, barra del usuario y menú según permisos (etapa 3).
 *
 * - Sin sesión se muestra solo el login; con sesión, el panel.
 * - Los elementos con data-permiso="a b" se muestran si el usuario tiene AL MENOS UNO
 *   de esos permisos (lo que no puede hacer, no se muestra). El servidor igual valida todo.
 * - 403 → aviso "No tenés permiso". Sesión vencida → vuelve al login con el motivo.
 */
(function () {
    const el = (id) => document.getElementById(id);

    const aplicarPermisos = () => {
        document.querySelectorAll('[data-permiso]').forEach((nodo) => {
            const requeridos = nodo.getAttribute('data-permiso').split(/\s+/).filter(Boolean);
            nodo.hidden = !window.OmbuAuth.tienePermiso(...requeridos);
        });
    };

    const vistaInicial = () => {
        if (window.OmbuAuth.tienePermiso('stock.ver')) return 'muro';
        if (window.OmbuAuth.tienePermiso('despachos.operar')) return 'nfc';
        return 'muro';
    };

    const mostrarPanel = (usuario) => {
        el('pantalla-login').hidden = true;
        el('app-principal').hidden = false;
        el('usuario-nombre-barra').textContent = usuario.nombre;
        el('usuario-rol-barra').textContent = usuario.rol;
        aplicarPermisos();
    };

    const mostrarLogin = (motivo) => {
        el('app-principal').hidden = true;
        el('pantalla-login').hidden = false;
        const aviso = el('login-error');
        aviso.textContent = motivo || '';
        aviso.hidden = !motivo;
        el('login-password').value = '';
        el('login-email').focus();
    };

    let temporizadorAviso = null;
    const avisar = (texto) => {
        const caja = el('aviso-global');
        caja.textContent = texto;
        caja.hidden = false;
        clearTimeout(temporizadorAviso);
        temporizadorAviso = setTimeout(() => { caja.hidden = true; }, 5000);
    };

    let yaInicio = false;
    window.addEventListener('ombu:sesion', (evento) => {
        const usuario = evento.detail;
        mostrarPanel(usuario);
        // Primera vez en esta carga: abrir la vista que corresponde al rol.
        if (!yaInicio) {
            yaInicio = true;
            window.ombuNavegar?.(vistaInicial());
        }
    });

    window.addEventListener('ombu:sin-sesion', (evento) => {
        yaInicio = false;
        mostrarLogin(evento.detail);
    });

    window.addEventListener('ombu:sin-permiso', (evento) => avisar(evento.detail));

    document.addEventListener('DOMContentLoaded', async () => {
        el('form-login').addEventListener('submit', async (evento) => {
            evento.preventDefault();
            const boton = el('login-boton');
            boton.disabled = true;
            el('login-error').hidden = true;
            const resultado = await window.OmbuAuth.login(el('login-email').value.trim(), el('login-password').value);
            boton.disabled = false;
            if (!resultado.ok) {
                el('login-error').textContent = resultado.error;
                el('login-error').hidden = false;
                el('login-password').value = '';
            }
        });

        el('btn-logout').addEventListener('click', () => window.OmbuAuth.logout());

        // Cambio de la contraseña propia
        const dialogo = el('dialogo-password');
        el('btn-cambiar-password').addEventListener('click', () => {
            el('form-password').reset();
            el('password-error').hidden = true;
            dialogo.showModal();
        });
        el('password-cancelar').addEventListener('click', () => dialogo.close());
        el('form-password').addEventListener('submit', async (evento) => {
            evento.preventDefault();
            const nueva = el('password-nueva').value;
            if (nueva !== el('password-repetida').value) {
                el('password-error').textContent = 'Las contraseñas nuevas no coinciden.';
                el('password-error').hidden = false;
                return;
            }
            const resultado = await window.OmbuAuth.cambiarPassword(el('password-actual').value, nueva);
            if (!resultado.ok) {
                el('password-error').textContent = resultado.error;
                el('password-error').hidden = false;
                return;
            }
            dialogo.close();
            avisar('Contraseña actualizada. Se cerraron tus otras sesiones.');
        });

        // Recuperar la sesión con la cookie de refresh (si no hay, queda el login).
        const restaurada = await window.OmbuAuth.restaurar();
        if (!restaurada) mostrarLogin();
    });
})();
