/**
 * Ombú · Sesión del panel (etapa 3).
 *
 * - El JWT de acceso (15 min) vive SOLO en memoria (esta variable): no se guarda en
 *   localStorage ni en sessionStorage, así un script inyectado no lo puede leer del almacenamiento.
 * - El refresh token va en una cookie httpOnly que pone el servidor; JavaScript no la ve.
 *   Al recargar la página la sesión se recupera con POST /api/auth/refresh.
 * - OmbuAuth.fetch agrega el token. Ante un 401 intenta un refresh y repite el pedido una vez;
 *   si el refresh falla, avisa 'ombu:sin-sesion' (la pantalla vuelve al login).
 *   Ante un 403 avisa 'ombu:sin-permiso' ("No tenés permiso").
 *
 * Eventos en window: 'ombu:sesion' (detail = usuario), 'ombu:sin-sesion' (detail = motivo),
 * 'ombu:sin-permiso' (detail = mensaje).
 */
(function () {
    const API_BASE = (window.OMBU_CONFIG && window.OMBU_CONFIG.API_BASE) || 'http://localhost:3000/api';

    let accessToken = null;
    let usuario = null;
    let refrescoEnCurso = null;
    let temporizador = null;

    const emitir = (nombre, detail) => window.dispatchEvent(new CustomEvent(nombre, { detail }));

    const limpiar = () => {
        accessToken = null;
        usuario = null;
        clearTimeout(temporizador);
    };

    /** Guarda la sesión que devolvió login/refresh y programa el refresh antes del vencimiento. */
    const establecer = (datos) => {
        accessToken = datos.access_token;
        usuario = datos.usuario;
        clearTimeout(temporizador);
        const segundos = Math.max(30, (Number(datos.expires_in) || 900) - 60);
        temporizador = setTimeout(() => { refrescar(); }, segundos * 1000);
        emitir('ombu:sesion', usuario);
    };

    const urlDe = (ruta) => (/^https?:\/\//.test(ruta) ? ruta : API_BASE + ruta);

    /** Renueva la sesión con la cookie. Varios 401 simultáneos comparten un solo refresh. */
    const refrescar = () => {
        if (!refrescoEnCurso) {
            refrescoEnCurso = fetch(urlDe('/auth/refresh'), { method: 'POST', credentials: 'include' })
                .then(async (res) => {
                    if (!res.ok) throw new Error(`refresh ${res.status}`);
                    establecer(await res.json());
                    return true;
                })
                .catch(() => {
                    const habiaSesion = usuario !== null;
                    limpiar();
                    if (habiaSesion) emitir('ombu:sin-sesion', 'Tu sesión venció. Ingresá de nuevo.');
                    return false;
                })
                .finally(() => { refrescoEnCurso = null; });
        }
        return refrescoEnCurso;
    };

    /** fetch con el JWT, cookies y manejo de 401/403. Acepta una ruta ('/canillas') o una URL completa. */
    const apiFetch = async (ruta, opciones = {}, reintentar = true) => {
        const headers = new Headers(opciones.headers || {});
        if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
        const respuesta = await fetch(urlDe(ruta), { ...opciones, headers, credentials: 'include' });

        if (respuesta.status === 401 && reintentar) {
            if (await refrescar()) return apiFetch(ruta, opciones, false);
            emitir('ombu:sin-sesion', 'Tu sesión venció. Ingresá de nuevo.');
        } else if (respuesta.status === 403) {
            const datos = await respuesta.clone().json().catch(() => ({}));
            emitir('ombu:sin-permiso', datos.error || 'No tenés permiso para realizar esta acción.');
        }
        return respuesta;
    };

    /** Login. Devuelve { ok: true, usuario } o { ok: false, error }. */
    const login = async (email, password) => {
        try {
            const res = await fetch(urlDe('/auth/login'), {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });
            const datos = await res.json().catch(() => ({}));
            if (!res.ok) return { ok: false, error: datos.error || `No se pudo ingresar (${res.status}).` };
            establecer(datos);
            return { ok: true, usuario };
        } catch (error) {
            return { ok: false, error: 'No hay conexión con el servidor.' };
        }
    };

    const logout = async () => {
        try {
            await fetch(urlDe('/auth/logout'), { method: 'POST', credentials: 'include' });
        } finally {
            limpiar();
            emitir('ombu:sin-sesion', null);
        }
    };

    /** Cambio de la contraseña propia: el servidor cierra las otras sesiones y devuelve una nueva. */
    const cambiarPassword = async (actual, nueva) => {
        const res = await apiFetch('/auth/password', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ actual, nueva })
        });
        const datos = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: false, error: datos.error || `Error (${res.status}).` };
        establecer(datos);
        return { ok: true };
    };

    /** Al cargar la página: intenta recuperar la sesión con la cookie de refresh. */
    const restaurar = () => refrescar();

    window.OmbuAuth = {
        API_BASE,
        fetch: apiFetch,
        login,
        logout,
        restaurar,
        cambiarPassword,
        usuario: () => usuario,
        tienePermiso: (...permisos) => !!usuario && permisos.some((p) => usuario.permisos.includes(p))
    };
})();
