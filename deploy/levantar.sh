#!/usr/bin/env bash
# Levanta Cervecería Ombú en modo despliegue (base en Supabase) y la publica.
#
#   ./deploy/levantar.sh                    # modo túnel: notebook + Cloudflare Tunnel (principal)
#   ./deploy/levantar.sh --vm               # modo VM: Caddy con HTTPS automático en SITE_ADDRESS
#   ./deploy/levantar.sh --sin-tunel        # solo local, en http://127.0.0.1:<CADDY_HTTP_PORT>
#   ./deploy/levantar.sh --primera-vez      # además verifica la base (no crea ni borra nada)
#   ./deploy/levantar.sh --env-file <ruta>  # otro .env (por defecto deploy/.env)
#
# Las migraciones NO se corren desde acá: en Supabase las corre el equipo (db/postgres/README.md).
# Se puede ejecutar varias veces: si ya está todo arriba, solo vuelve a mostrar la URL.
# No imprime contraseñas, secretos ni la cadena de conexión.
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$RAIZ"

ENV_FILE="deploy/.env"
# Nombre del proyecto de compose (volúmenes y red). OMBU_PROYECTO solo para pruebas en paralelo.
PROYECTO="${OMBU_PROYECTO:-ombu-deploy}"
RUNTIME="deploy/runtime"
PID_TUNEL="$RUNTIME/cloudflared.pid"
LOG_TUNEL="$RUNTIME/cloudflared.log"
TIMEOUT_HEALTH=180
TIMEOUT_TUNEL=60
TIMEOUT_TLS=180

PRIMERA_VEZ=false
SIN_TUNEL=false
MODO_VM=false
while [ $# -gt 0 ]; do
    case "$1" in
        --primera-vez) PRIMERA_VEZ=true ;;
        --sin-tunel)   SIN_TUNEL=true ;;
        --vm)          MODO_VM=true ;;
        --env-file)    ENV_FILE="${2:?--env-file necesita una ruta}"; shift ;;
        *) echo "Opción desconocida: $1 (usar --vm, --sin-tunel, --primera-vez o --env-file <ruta>)"; exit 2 ;;
    esac
    shift
done

paso()  { echo; echo "==> $*"; }
ok()    { echo "    OK: $*"; }
aviso() { echo "    AVISO: $*"; }
error() { echo; echo "ERROR: $*" >&2; exit 1; }

dc() {
    docker compose -p "$PROYECTO" --env-file "$ENV_FILE" -f docker-compose.deploy.yml "$@"
}

# ---------------------------------------------------------------- 1. Requisitos
paso "Verificando requisitos"
command -v docker >/dev/null || error "No se encontró 'docker'. Instalá Docker Engine / Docker Desktop."
docker info >/dev/null 2>&1 || error "Docker no responde o tu usuario no tiene permiso (¿Docker Desktop abierto? ¿usuario en el grupo 'docker'?)."
docker compose version >/dev/null 2>&1 || error "Falta 'docker compose' v2 (el plugin)."
ok "Docker y docker compose v2"

CLOUDFLARED="$(command -v cloudflared || true)"
[ -z "$CLOUDFLARED" ] && [ -x "$HOME/.local/bin/cloudflared" ] && CLOUDFLARED="$HOME/.local/bin/cloudflared"
if [ "$SIN_TUNEL" = false ] && [ "$MODO_VM" = false ]; then
    [ -n "$CLOUDFLARED" ] || error "No se encontró 'cloudflared'. Instalalo o usá --sin-tunel para probar solo en local."
    ok "cloudflared ($("$CLOUDFLARED" --version 2>&1 | head -1))"
fi

[ -f "$ENV_FILE" ] || error "Falta $ENV_FILE. Copiá deploy/.env.deploy.example y completalo (se pasa en privado, nunca por git)."
# Un .env guardado en Windows (CRLF) agrega "\r" a cada valor y rompe contraseñas y la cadena de conexión.
if grep -q $'\r' "$ENV_FILE"; then
    error "$ENV_FILE tiene fin de línea de Windows (CRLF). Corregilo con: sed -i 's/\r\$//' $ENV_FILE"
fi
set -a
# shellcheck disable=SC1090
case "$ENV_FILE" in /*) . "$ENV_FILE" ;; *) . "./$ENV_FILE" ;; esac
set +a
for v in DATABASE_URL RABBITMQ_USER RABBITMQ_PASS JWT_SECRET COMPROBANTE_SECRET; do
    [ -n "${!v:-}" ] || error "La variable $v está vacía en $ENV_FILE."
done
case "$DATABASE_URL" in
    postgres://*|postgresql://*) ;;
    *) error "DATABASE_URL no parece una cadena de PostgreSQL (postgresql://usuario:contraseña@host:5432/base)." ;;
esac
[ "${DATABASE_SSL:-true}" = "true" ] || aviso "DATABASE_SSL no es 'true': Supabase exige SSL (está bien solo para una base local de prueba)."
[ "${#JWT_SECRET}" -ge 32 ] && [ "${#COMPROBANTE_SECRET}" -ge 32 ] \
    || error "JWT_SECRET y COMPROBANTE_SECRET deben tener al menos 32 caracteres (openssl rand -hex 32)."
[ "$JWT_SECRET" != "$COMPROBANTE_SECRET" ] || error "JWT_SECRET y COMPROBANTE_SECRET tienen que ser distintos."
if [ -n "${BASIC_AUTH_USER:-}" ] && [ -z "${BASIC_AUTH_PASSWORD:-}" ]; then
    error "BASIC_AUTH_USER tiene valor pero BASIC_AUTH_PASSWORD está vacía (dejá las dos vacías para no usar basic auth)."
fi
ok "$ENV_FILE completo"

# Saltos de proxy delante de la API: túnel = Cloudflare + Caddy (2); VM o local = solo Caddy (1).
# Con un valor menor, todos los usuarios comparten la IP del proxy y el límite de intentos del login.
if [ "$SIN_TUNEL" = false ] && [ "$MODO_VM" = false ]; then
    export TRUST_PROXY=2
else
    export TRUST_PROXY=1
fi

PUERTO_LOCAL="${CADDY_HTTP_PORT:-127.0.0.1:8088}"
PUERTO_LOCAL="${PUERTO_LOCAL##*:}"
URL_LOCAL="http://127.0.0.1:${PUERTO_LOCAL}"

if [ "$MODO_VM" = true ]; then
    case "${SITE_ADDRESS:-}" in
        ""|:*) error "Modo --vm: SITE_ADDRESS debe ser el dominio de la VM (ej. ombu-ucp.brazilsouth.cloudapp.azure.com), no '${SITE_ADDRESS:-}'." ;;
    esac
    [ -n "${ACME_EMAIL:-}" ] || error "Modo --vm: falta ACME_EMAIL en $ENV_FILE (lo usa Let's Encrypt para avisos del certificado)."
    [ "${CADDY_HTTP_PORT:-}" = "80" ] && [ "${CADDY_HTTPS_PORT:-}" = "443" ] \
        || error "Modo --vm: CADDY_HTTP_PORT=80 y CADDY_HTTPS_PORT=443 (públicos) son obligatorios para obtener el certificado."
    ok "Modo VM: https://${SITE_ADDRESS}"
else
    case "${SITE_ADDRESS:-:80}" in
        :*) ;;
        *) error "Modo túnel/local: SITE_ADDRESS tiene que ser ':80' (el dominio es solo para --vm)." ;;
    esac
fi

# --------------------------------------------- 2. Archivos generados (no versionados)
paso "Generando configuración del cliente y de Caddy"
mkdir -p "$RUNTIME"
cat > "$RUNTIME/config.js" <<'EOF'
// Generado por deploy/levantar.sh — NO editar ni commitear.
// Sin tokens en el cliente: cada persona y cada terminal ingresa con su usuario.
(function () {
    window.OMBU_CONFIG = {
        API_BASE: window.location.origin + '/api'
    };
})();
EOF
chmod 644 "$RUNTIME/config.js"

if [ -n "${BASIC_AUTH_USER:-}" ]; then
    BASIC_AUTH_HASH="$(docker run --rm -e P="$BASIC_AUTH_PASSWORD" caddy:2-alpine sh -c 'caddy hash-password --plaintext "$P"')"
    export BASIC_AUTH_HASH
    cat > "$RUNTIME/basic_auth.caddy" <<'EOF'
# Generado por deploy/levantar.sh: basic auth activado (BASIC_AUTH_USER tiene valor).
@estaticos not path /api/*
basic_auth @estaticos {
	{$BASIC_AUTH_USER} {$BASIC_AUTH_HASH}
}
EOF
    ok "config.js listo; basic auth ACTIVADO para las páginas (usuario: $BASIC_AUTH_USER)"
else
    export BASIC_AUTH_HASH=""
    echo "# Generado por deploy/levantar.sh: basic auth apagado (BASIC_AUTH_USER vacío)." > "$RUNTIME/basic_auth.caddy"
    ok "config.js listo; basic auth apagado (se entra solo con el login del panel)"
fi
chmod 644 "$RUNTIME/basic_auth.caddy"

# ---------------------------------------------------------------- 3. Contenedores
paso "Construyendo y levantando contenedores (la primera vez tarda unos minutos)"
dc up -d --build --remove-orphans
ok "Contenedores iniciados (TRUST_PROXY=$TRUST_PROXY)"

# ---------------------------------------------------- 4. Verificación de la base
if [ "$PRIMERA_VEZ" = true ]; then
    paso "Verificando la base (solo lectura: no crea, migra ni borra nada)"
    # Desde el contenedor de la API, con la misma cadena y SSL que va a usar. No imprime la cadena.
    if ! salida="$(dc exec -T api node -e '
        const { pool } = require("./config/db");
        (async () => {
            const r = await pool.query(`SELECT to_regclass($$public.usuario$$) IS NOT NULL AS usuario,
                EXISTS (SELECT 1 FROM pg_proc WHERE proname = $$sp_retirar_barril$$) AS stock006`);
            const { usuario, stock006 } = r.rows[0];
            if (!usuario) { console.log("SIN_TABLA_USUARIO"); process.exit(3); }
            const n = await pool.query("SELECT count(*)::int AS n FROM usuario WHERE activo");
            console.log(`OK usuarios_activos=${n.rows[0].n} stock006=${stock006}`);
            await pool.end();
        })().catch((e) => { console.log(`ERROR_BASE ${e.code || ""} ${e.message}`); process.exit(4); });
    ' 2>&1)"; then
        case "$salida" in
            *SIN_TABLA_USUARIO*) error "La base responde pero no existe la tabla usuario: faltan las migraciones (001 → 006 → 090) en Supabase." ;;
            *) error "La base no responde desde la API: ${salida##*ERROR_BASE }. Revisá DATABASE_URL (Session pooler, usuario ombu_app) y DATABASE_SSL=true." ;;
        esac
    fi
    salida="$(printf '%s\n' "$salida" | tail -n 1)"   # la última línea es el resultado (antes puede haber logs)
    case "$salida" in
        *"stock006=false"*) aviso "Falta la migración 006_stock_api.sql en la base (el módulo de stock no va a funcionar)." ;;
    esac
    case "$salida" in
        *"usuarios_activos=0 "*) aviso "No hay usuarios activos: crealos con 'npm --prefix server run crear-usuario' apuntando a la base." ;;
    esac
    ok "Base accesible y con la tabla usuario (${salida#OK })"
fi

# ---------------------------------------------------------------- 5. Health
paso "Esperando /api/health (máx. ${TIMEOUT_HEALTH}s)"
inicio=$SECONDS
until dc exec -T api wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null | grep '"ok":true' >/dev/null; do
    if [ $((SECONDS - inicio)) -ge $TIMEOUT_HEALTH ]; then
        dc exec -T api wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null || dc logs --tail 20 api
        echo
        error "La API no quedó sana. Si dice postgres: caido, revisá DATABASE_URL (o corré con --primera-vez para ver el error)."
    fi
    sleep 3
done
ok "API sana (PostgreSQL, Redis y RabbitMQ OK)"

if [ "$MODO_VM" = true ]; then
    paso "Esperando el certificado HTTPS de Let's Encrypt (máx. ${TIMEOUT_TLS}s)"
    inicio=$SECONDS
    # --resolve apunta el dominio a esta máquina: valida certificado y proxy sin depender del DNS local.
    until curl -fsS --resolve "${SITE_ADDRESS}:443:127.0.0.1" "https://${SITE_ADDRESS}/api/health" 2>/dev/null | grep '"ok":true' >/dev/null; do
        if [ $((SECONDS - inicio)) -ge $TIMEOUT_TLS ]; then
            dc logs caddy 2>&1 | grep -iE "error|challenge|certificate" | tail -5 || true
            error "Caddy no obtuvo el certificado. Verificá que el DNS de ${SITE_ADDRESS} apunte a esta VM y que 80/443 estén abiertos."
        fi
        sleep 5
    done
    echo "https://${SITE_ADDRESS}" > "$RUNTIME/url_publica.txt"
    URL_FINAL="https://${SITE_ADDRESS}"
else
    paso "Verificando Caddy en $URL_LOCAL"
    inicio=$SECONDS
    until curl -fsS "$URL_LOCAL/api/health" 2>/dev/null | grep '"ok":true' >/dev/null; do
        [ $((SECONDS - inicio)) -ge 60 ] && error "Caddy no responde en $URL_LOCAL. Mirá: docker compose -p $PROYECTO logs caddy"
        sleep 2
    done
    ok "Caddy responde en $URL_LOCAL"
fi

if [ "$MODO_VM" = false ] && [ "$SIN_TUNEL" = true ]; then
    URL_FINAL="$URL_LOCAL"
    echo "$URL_FINAL" > "$RUNTIME/url_publica.txt"
fi

# ---------------------------------------------------------------- 6. Túnel
if [ "$MODO_VM" = false ] && [ "$SIN_TUNEL" = false ]; then
    paso "Publicando con Cloudflare Tunnel"
    if [ -f "$PID_TUNEL" ] && kill -0 "$(cat "$PID_TUNEL")" 2>/dev/null; then
        ok "El túnel ya estaba activo (PID $(cat "$PID_TUNEL"))"
    else
        : > "$LOG_TUNEL"
        nohup "$CLOUDFLARED" tunnel --no-autoupdate --url "http://localhost:${PUERTO_LOCAL}" >"$LOG_TUNEL" 2>&1 &
        echo $! > "$PID_TUNEL"
    fi
    inicio=$SECONDS
    URL_FINAL=""
    until [ -n "$URL_FINAL" ]; do
        URL_FINAL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG_TUNEL" | head -1 || true)"
        [ $((SECONDS - inicio)) -ge $TIMEOUT_TUNEL ] && error "cloudflared no devolvió una URL. Revisá $LOG_TUNEL"
        sleep 2
    done
    echo "$URL_FINAL" > "$RUNTIME/url_publica.txt"
fi

echo
echo "================================================================"
echo "  CERVECERÍA OMBÚ PUBLICADA"
echo "  URL:       $URL_FINAL"
echo "  Ingreso:   con un usuario del panel (los crea el equipo en Supabase)"
[ -n "${BASIC_AUTH_USER:-}" ] && echo "  Páginas:   además piden basic auth (usuario $BASIC_AUTH_USER, contraseña en $ENV_FILE)"
echo "  Salud:     $URL_FINAL/api/health"
echo "  Probar:    ./deploy/smoke-test.sh $URL_FINAL"
echo "  Apagar:    ./deploy/apagar.sh   (no borra datos)"
echo "================================================================"
