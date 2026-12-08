#!/usr/bin/env bash
# Despliegue completo en la VM desde esta máquina (por SSH). Opcional: el modo principal es el túnel.
#   ./deploy/desplegar_vm.sh <IP> <FQDN> <ACME_EMAIL> [rama]      (rama por defecto: final)
# Pasos: genera deploy/runtime/vm.env (si no existe) → prepara la VM → copia el .env → levanta en modo --vm.
# Antes de correrlo, completá DATABASE_URL en deploy/runtime/vm.env (Session pooler de Supabase).
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IP="${1:?Uso: desplegar_vm.sh <IP> <FQDN> <ACME_EMAIL> [rama]}"
FQDN="${2:?Falta FQDN}"
EMAIL="${3:?Falta ACME_EMAIL}"
RAMA="${4:-final}"
VM="azureuser@${IP}"
SSH_OPTS=(-i "$HOME/.ssh/id_ed25519" -o StrictHostKeyChecking=accept-new)
ENV_VM="$RAIZ/deploy/runtime/vm.env"

echo "==> 1/4 .env de la VM"
"$RAIZ/deploy/generar_env_vm.sh" "$FQDN" "$EMAIL"
grep -q '^DATABASE_URL=.\+' "$ENV_VM" \
    || { echo "ERROR: completá DATABASE_URL en $ENV_VM y volvé a correr este script." >&2; exit 1; }

echo "==> 2/4 Preparando la VM (Docker, jq, swap, repo en la rama $RAMA)"
ssh "${SSH_OPTS[@]}" "$VM" "RAMA=$RAMA bash -s" < "$RAIZ/deploy/preparar_vm.sh"

echo "==> 3/4 Copiando deploy/.env (privado) a la VM"
scp "${SSH_OPTS[@]}" -q "$ENV_VM" "$VM:ombu/deploy/.env"
ssh "${SSH_OPTS[@]}" "$VM" 'chmod 600 ~/ombu/deploy/.env'

echo "==> 4/4 Levantando en modo VM (verifica la base, no la modifica)"
# sg docker: el grupo recién agregado no aplica a la sesión SSH actual.
ssh "${SSH_OPTS[@]}" -t "$VM" "cd ~/ombu && sg docker -c './deploy/levantar.sh --vm --primera-vez'"
