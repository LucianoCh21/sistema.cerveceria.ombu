#!/usr/bin/env bash
# Smoke test del despliegue (etapa 5). Corre contra la URL pública desde cualquier máquina:
# solo usa HTTP (curl + jq), sin docker exec ni SQL.
#
#   ./deploy/smoke-test.sh [URL]                       (por defecto: deploy/runtime/url_publica.txt)
#   ./deploy/smoke-test.sh --credenciales <archivo> [URL]
#
# Credenciales de prueba: variables de entorno (o un archivo FUERA del repo con estas líneas,
# pasado con --credenciales; ej. deploy/runtime/smoke.env, que .gitignore excluye):
#   SMOKE_ADMIN_EMAIL      SMOKE_ADMIN_PASSWORD
#   SMOKE_ENCARGADO_EMAIL  SMOKE_ENCARGADO_PASSWORD   (vinculado a un empleado Encargado)
#   SMOKE_CAJERO_EMAIL     SMOKE_CAJERO_PASSWORD
#   SMOKE_TERMINAL_EMAIL   SMOKE_TERMINAL_PASSWORD
# Datos del despacho de prueba (opcionales): SMOKE_TARJETA (A1B2C3D4E5), SMOKE_CANILLA (1), SMOKE_FORMATO (1).
#
# Recorre: health · login de cada rol y /me · 401 sin token y con contraseña incorrecta · 403 por rol ·
#          resumen de stock (y su caché) · autenticación NFC · despacho de prueba + repetición idempotente ·
#          comprobante firmado · movimiento de stock del despacho · refresh y logout.
# ATENCIÓN: hace UN despacho real (descuenta saldo de la tarjeta y litros del barril de la canilla).
# Hace 6 logins: el límite es 10 por minuto por IP, así que no lo corras dos veces seguidas.
# No imprime contraseñas ni tokens (tampoco quedan en los argumentos de los procesos).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

CRED=""
URL=""
while [ $# -gt 0 ]; do
    case "$1" in
        --credenciales) CRED="${2:?--credenciales necesita un archivo}"; shift ;;
        -*) echo "Opción desconocida: $1"; exit 2 ;;
        *) URL="$1" ;;
    esac
    shift
done
if [ -n "$CRED" ]; then
    [ -f "$CRED" ] || { echo "No existe $CRED"; exit 2; }
    set -a
    # shellcheck disable=SC1090
    . "$CRED"
    set +a
fi
[ -n "$URL" ] || URL="$(cat deploy/runtime/url_publica.txt 2>/dev/null || true)"
[ -n "$URL" ] || { echo "Falta la URL (argumento o deploy/runtime/url_publica.txt)."; exit 2; }
URL="${URL%/}"
command -v curl >/dev/null || { echo "Falta curl."; exit 2; }
command -v jq >/dev/null || { echo "Falta jq (sudo apt install jq)."; exit 2; }

ROLES=(ADMIN ENCARGADO CAJERO TERMINAL)
for r in "${ROLES[@]}"; do
    e="SMOKE_${r}_EMAIL"; p="SMOKE_${r}_PASSWORD"
    [ -n "${!e:-}" ] && [ -n "${!p:-}" ] || { echo "Faltan $e / $p (variables de entorno o --credenciales)."; exit 2; }
done
TARJETA="${SMOKE_TARJETA:-A1B2C3D4E5}"
CANILLA="${SMOKE_CANILLA:-1}"
FORMATO="${SMOKE_FORMATO:-1}"

TMP="$(mktemp -d)"
chmod 700 "$TMP"
trap 'rm -rf "$TMP"' EXIT
BODY="$TMP/body"

PASA=0; FALLA=0
ok()    { PASA=$((PASA + 1)); echo "  OK    $*"; }
falla() { FALLA=$((FALLA + 1)); echo "  FALLA $*"; }
seccion() { echo; echo "== $*"; }
# esperar <descripción> <código esperado> <código obtenido> [detalle]
esperar() {
    if [ "$3" = "$2" ]; then ok "$1 -> HTTP $3${4:+ ($4)}"; else falla "$1 -> HTTP $3, se esperaba $2${4:+ ($4)} $(jq -c '{codigo,error}' "$BODY" 2>/dev/null)"; fi
}

# pedir <método> <ruta> [rol|-] [json|-] [cabecera extra]: deja el cuerpo en $BODY e imprime el código HTTP.
# El token va en un archivo de cabeceras (curl -H @archivo) y el cuerpo por stdin.
pedir() {
    local metodo="$1" ruta="$2" rol="${3:--}" datos="${4:--}" extra="${5:-}"
    local args=(-s -o "$BODY" -w '%{http_code}' -X "$metodo" --max-time 30)
    [ "$rol" != "-" ] && args+=(-H "@$TMP/h_$rol")
    [ -n "$extra" ] && args+=(-H "$extra")
    if [ "$datos" != "-" ]; then
        printf '%s' "$datos" | curl "${args[@]}" -H 'Content-Type: application/json' --data-binary @- "$URL$ruta"
    else
        curl "${args[@]}" "$URL$ruta"
    fi
}

# login <ROL> [cookie-jar]: guarda la cabecera Authorization en $TMP/h_<ROL>. Imprime el código HTTP.
login() {
    local rol="$1" jar="${2:-}" e="SMOKE_${1}_EMAIL" p="SMOKE_${1}_PASSWORD" codigo
    local args=(-s -o "$BODY" -w '%{http_code}' --max-time 30 -H 'Content-Type: application/json')
    [ -n "$jar" ] && args+=(-c "$jar")
    for intento in 1 2; do
        codigo=$(E="${!e}" P="${!p}" jq -n '{email: env.E, password: env.P}' \
            | curl "${args[@]}" --data-binary @- "$URL/api/auth/login")
        [ "$codigo" = "429" ] && [ "$intento" = 1 ] || break
        echo "  ..    límite de logins por minuto alcanzado: espero 60 s y reintento" >&2
        sleep 61
    done
    if [ "$codigo" = "200" ]; then
        ( umask 077; printf 'Authorization: Bearer %s\n' "$(jq -r .access_token "$BODY")" > "$TMP/h_$rol" )
    fi
    echo "$codigo"
}

echo "Smoke test de Cervecería Ombú contra $URL ($(date -Is))"

seccion "Salud y páginas"
c=$(pedir GET /api/health)
esperar "GET /api/health" 200 "$c" "$(jq -c .servicios "$BODY" 2>/dev/null)"
c=$(curl -s -o "$BODY" -w '%{http_code}' --max-time 30 "$URL/")
case "$c" in
    200) ok "GET / -> HTTP 200 (panel; basic auth apagado)" ;;
    401) ok "GET / -> HTTP 401 (basic auth activado para las páginas)" ;;
    *)   falla "GET / -> HTTP $c" ;;
esac
cabeceras=$(curl -s -D - -o /dev/null --max-time 30 "$URL/api/health" | tr -d '\r')
for h in 'x-content-type-options: nosniff' 'x-frame-options: DENY' 'referrer-policy: no-referrer'; do
    grep -qi "^$h" <<<"$cabeceras" && ok "cabecera $h" || falla "falta la cabecera $h"
done

seccion "Autenticación"
c=$(pedir GET /api/canillas)
esperar "GET /api/canillas sin token" 401 "$c"
c=$(pedir POST /api/auth/login - '{"email":"smoke-no-existe@ombu.invalid","password":"incorrecta-123"}')
if [ "$c" = "429" ]; then
    echo "  ..    límite de logins por minuto alcanzado: espero 60 s y reintento"
    sleep 61
    c=$(pedir POST /api/auth/login - '{"email":"smoke-no-existe@ombu.invalid","password":"incorrecta-123"}')
fi
esperar "login con usuario inexistente" 401 "$c"
declare -A ROL_ESPERADO=([ADMIN]=Admin [ENCARGADO]=Encargado [CAJERO]=Cajero [TERMINAL]=Terminal)
for r in "${ROLES[@]}"; do
    c=$(login "$r")
    if [ "$c" != "200" ]; then
        falla "login $r -> HTTP $c $(jq -c '{codigo,error}' "$BODY" 2>/dev/null)"
        continue
    fi
    c=$(pedir GET /api/auth/me "$r")
    rol=$(jq -r '.usuario.rol // empty' "$BODY" 2>/dev/null)
    if [ "$c" = "200" ] && [ "$rol" = "${ROL_ESPERADO[$r]}" ]; then
        ok "login $r y /me -> rol $rol, $(jq '.usuario.permisos | length' "$BODY") permisos"
    else
        falla "/me de $r -> HTTP $c, rol '$rol' (se esperaba ${ROL_ESPERADO[$r]})"
    fi
done
for r in "${ROLES[@]}"; do
    [ -f "$TMP/h_$r" ] || { echo; echo "No se pudo ingresar con todos los roles: se corta acá."; echo "Resultado: $PASA OK, $((FALLA)) FALLA"; exit 1; }
done

seccion "Permisos por rol (403)"
c=$(pedir POST /api/canillas/"$CANILLA"/cambiar-barril CAJERO '{"id_barril":1,"motivo":"smoke test"}')
esperar "Cajero cambia un barril" 403 "$c"
c=$(pedir GET /api/stock/resumen TERMINAL)
esperar "Terminal pide el resumen de stock" 403 "$c"
c=$(pedir GET /api/usuarios ENCARGADO)
esperar "Encargado lista usuarios" 403 "$c"
c=$(pedir GET /api/usuarios ADMIN)
esperar "Admin lista usuarios" 200 "$c"

seccion "Stock"
c=$(pedir GET /api/stock/resumen ENCARGADO)
esperar "resumen de stock (Encargado)" 200 "$c" "$(jq -r '"\(.data | length) cervezas, origen \(.origen)"' "$BODY" 2>/dev/null)"
c=$(pedir GET /api/stock/resumen CAJERO)
esperar "resumen de stock otra vez (Cajero, solo lectura)" 200 "$c" "origen $(jq -r .origen "$BODY" 2>/dev/null)"
c=$(pedir GET /api/stock/deposito ENCARGADO)
esperar "barriles en depósito" 200 "$c" "$(jq '.data | length' "$BODY" 2>/dev/null) barriles"
c=$(pedir GET /api/canillas CAJERO)
esperar "canillas" 200 "$c" "$(jq 'length' "$BODY" 2>/dev/null) canillas"

seccion "Terminal NFC y despacho de prueba (tarjeta $TARJETA, canilla $CANILLA, formato $FORMATO)"
c=$(pedir POST /api/nfc/autenticar TERMINAL "{\"id_tarjeta\":\"$TARJETA\",\"id_canilla\":$CANILLA}")
esperar "autenticación NFC" 200 "$c" "ttl $(jq -r '.ttl_segundos // "?"' "$BODY" 2>/dev/null) s"
CLAVE="smoke-$(date +%s)-$$"
DESPACHO="{\"id_tarjeta\":\"$TARJETA\",\"id_canilla\":$CANILLA,\"id_formato\":$FORMATO}"
c=$(pedir POST /api/despachos TERMINAL "$DESPACHO" "Idempotency-Key: $CLAVE")
ID=""; COMPROBANTE=""; BARRIL=""
if [ "$c" = "201" ]; then
    ID=$(jq -r .id_despacho "$BODY"); COMPROBANTE=$(jq -r .comprobante_url "$BODY"); BARRIL=$(jq -r .id_barril "$BODY")
    ok "despacho -> HTTP 201, #$ID: $(jq -r '"\(.formato) de \(.cerveza), \(.mililitros_servidos) ml, $\(.importe_cobrado), saldo $\(.saldo_restante)"' "$BODY")"
else
    falla "despacho -> HTTP $c $(jq -c '{codigo,error}' "$BODY" 2>/dev/null)"
fi
if [ -n "$ID" ]; then
    c=$(pedir POST /api/despachos TERMINAL "$DESPACHO" "Idempotency-Key: $CLAVE")
    if [ "$c" = "200" ] && [ "$(jq -r .idempotencia_aplicada "$BODY")" = "true" ] && [ "$(jq -r .id_despacho "$BODY")" = "$ID" ]; then
        ok "repetición con la misma Idempotency-Key -> HTTP 200, mismo despacho #$ID (no se cobra dos veces)"
    else
        falla "repetición con la misma clave -> HTTP $c, id $(jq -r .id_despacho "$BODY" 2>/dev/null)"
    fi
    c=$(curl -s -o "$TMP/comprobante.pdf" -w '%{http_code}' --max-time 30 "$URL$COMPROBANTE")
    if [ "$c" = "200" ] && [ "$(head -c 4 "$TMP/comprobante.pdf")" = "%PDF" ]; then
        ok "comprobante firmado -> HTTP 200, PDF de $(wc -c < "$TMP/comprobante.pdf") bytes"
    else
        falla "comprobante firmado -> HTTP $c"
    fi
    c=$(pedir GET "/api/despachos/$ID/comprobante?exp=9999999999&firma=adulterada")
    [ "$c" -ge 400 ] && [ "$c" -lt 500 ] && ok "comprobante con firma adulterada -> HTTP $c" || falla "comprobante con firma adulterada -> HTTP $c"
    c=$(pedir GET "/api/stock/movimientos?id_barril=$BARRIL&por_pagina=10" ENCARGADO)
    mov=$(jq -r --arg id "$ID" '[.movimientos[] | select((.id_despacho|tostring) == $id)][0] | if . then "\(.tipo_movimiento) \(.delta_litros) L" else empty end' "$BODY" 2>/dev/null)
    [ "$c" = "200" ] && [ -n "$mov" ] && ok "movimiento de stock del despacho #$ID en el barril $BARRIL: $mov" \
        || falla "no aparece el movimiento del despacho #$ID en /api/stock/movimientos (HTTP $c)"
fi

seccion "Sesión: refresh y logout"
JAR="$TMP/cookies"
c=$(login ENCARGADO "$JAR")
esperar "login con cookie de refresh" 200 "$c"
if [[ "$URL" == http://* ]] && ! [[ "$URL" =~ ^http://(localhost|127\.0\.0\.1)(:|/|$) ]]; then
    echo "  --    refresh omitido: la cookie es Secure y la URL no es HTTPS"
else
    c=$(curl -s -o "$BODY" -w '%{http_code}' --max-time 30 -b "$JAR" -c "$JAR" -X POST "$URL/api/auth/refresh")
    esperar "refresh con la cookie" 200 "$c"
    c=$(curl -s -o "$BODY" -w '%{http_code}' --max-time 30 -b "$JAR" -X POST "$URL/api/auth/logout")
    esperar "logout" 204 "$c"
    c=$(curl -s -o "$BODY" -w '%{http_code}' --max-time 30 -b "$JAR" -X POST "$URL/api/auth/refresh")
    esperar "refresh después del logout" 401 "$c"
fi

echo
echo "Resultado: $PASA OK, $FALLA FALLA"
[ "$FALLA" -eq 0 ]
