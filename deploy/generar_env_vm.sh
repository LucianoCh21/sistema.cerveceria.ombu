#!/usr/bin/env bash
# Genera un .env de despliegue NUEVO con secretos propios (distintos de los de desarrollo).
#
#   ./deploy/generar_env_vm.sh --tunel                 -> deploy/runtime/tunel.env (notebook + Cloudflare Tunnel)
#   ./deploy/generar_env_vm.sh <FQDN> <ACME_EMAIL>     -> deploy/runtime/vm.env    (VM con dominio)
#
# Se guarda en deploy/runtime/ (excluido por .gitignore, permisos 600). Nunca se commitea.
# DATABASE_URL queda VACÍA: se completa a mano con la cadena del Session pooler de Supabase
# (usuario ombu_app). No se imprimen los valores generados.
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
USO="Uso: generar_env_vm.sh --tunel   |   generar_env_vm.sh <FQDN> <ACME_EMAIL>"

if [ "${1:-}" = "--tunel" ]; then
    SALIDA="$RAIZ/deploy/runtime/tunel.env"
    SITE=":80"; HTTP="127.0.0.1:8088"; HTTPS="127.0.0.1:8443"; EMAIL=""; ORIGEN="http://localhost"
else
    FQDN="${1:?$USO}"
    EMAIL="${2:?$USO}"
    SALIDA="$RAIZ/deploy/runtime/vm.env"
    SITE="$FQDN"; HTTP="80"; HTTPS="443"; ORIGEN="https://${FQDN}"
fi

if [ -e "$SALIDA" ]; then
    echo "Ya existe $SALIDA: no se pisa (borralo a mano si querés regenerarlo)."
    exit 0
fi
mkdir -p "$(dirname "$SALIDA")"
umask 077
R() { openssl rand -hex "$1"; }
sed -e "s|^SITE_ADDRESS=.*|SITE_ADDRESS=${SITE}|" \
    -e "s|^CADDY_HTTP_PORT=.*|CADDY_HTTP_PORT=${HTTP}|" \
    -e "s|^CADDY_HTTPS_PORT=.*|CADDY_HTTPS_PORT=${HTTPS}|" \
    -e "s|^ACME_EMAIL=.*|ACME_EMAIL=${EMAIL}|" \
    -e "s|^CLIENT_ORIGIN=.*|CLIENT_ORIGIN=${ORIGEN}|" \
    -e "s|^RABBITMQ_PASS=.*|RABBITMQ_PASS=$(R 16)|" \
    -e "s|^JWT_SECRET=.*|JWT_SECRET=$(R 32)|" \
    -e "s|^COMPROBANTE_SECRET=.*|COMPROBANTE_SECRET=$(R 32)|" \
    "$RAIZ/deploy/.env.deploy.example" > "$SALIDA"
echo "OK: $SALIDA generado (permisos 600). No se imprimen los valores."
echo "Falta completar DATABASE_URL a mano (Session pooler de Supabase, usuario ombu_app):"
echo "    nano $SALIDA"
