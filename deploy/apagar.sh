#!/usr/bin/env bash
# Apaga el túnel y los contenedores de Cervecería Ombú SIN borrar volúmenes.
# La base está en Supabase: apagar no la toca.
#   ./deploy/apagar.sh [--env-file <ruta>]     (por defecto deploy/.env)
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$RAIZ"
PID_TUNEL="deploy/runtime/cloudflared.pid"
ENV_FILE="deploy/.env"
[ "${1:-}" = "--env-file" ] && ENV_FILE="${2:?--env-file necesita una ruta}"

echo "==> Cerrando Cloudflare Tunnel"
if [ -f "$PID_TUNEL" ] && kill -0 "$(cat "$PID_TUNEL")" 2>/dev/null; then
    kill "$(cat "$PID_TUNEL")" && echo "    OK: túnel cerrado"
else
    echo "    El túnel no estaba activo"
fi
rm -f "$PID_TUNEL" deploy/runtime/url_publica.txt

echo "==> Deteniendo contenedores (los volúmenes NO se borran)"
# El .env solo se necesita para interpolar el compose (las variables con :? son obligatorias).
docker compose -p "${OMBU_PROYECTO:-ombu-deploy}" --env-file "$ENV_FILE" -f docker-compose.deploy.yml down
echo "    OK: stack detenido. Para volver: ./deploy/levantar.sh (sin --primera-vez)"
