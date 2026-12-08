#!/usr/bin/env bash
# Se ejecuta EN la VM (Ubuntu 24.04), como el usuario con sudo (ej. azureuser).
# Instala Docker, jq y 1 GB de swap, y clona o actualiza el repo. Es idempotente.
#   ssh azureuser@<IP> 'RAMA=final bash -s' < deploy/preparar_vm.sh
# La base es Supabase: en la VM no corre ninguna base de datos (alcanza con 2 GB de RAM).
set -euo pipefail

REPO="https://github.com/LucianoCh21/sistema.cerveceria.ombu.git"
RAMA="${RAMA:-final}"
DESTINO="$HOME/ombu"

echo "==> Arquitectura: $(uname -m)"

echo "==> Docker y jq"
if ! command -v docker >/dev/null; then
    curl -fsSL https://get.docker.com | sudo sh
fi
sudo usermod -aG docker "$USER"
sudo docker compose version
command -v jq >/dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq jq; }

echo "==> Swap de 1 GB"
if ! sudo swapon --show | grep -q /swapfile; then
    sudo fallocate -l 1G /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
    sudo swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi
free -h

echo "==> Repositorio (rama $RAMA)"
if [ -d "$DESTINO/.git" ]; then
    git -C "$DESTINO" fetch origin
    git -C "$DESTINO" checkout "$RAMA"
    git -C "$DESTINO" pull --ff-only origin "$RAMA"
else
    git clone --branch "$RAMA" "$REPO" "$DESTINO"
fi
git -C "$DESTINO" log --oneline -1
echo "OK: VM preparada. Falta copiar deploy/.env (con DATABASE_URL) y ejecutar ./deploy/levantar.sh --vm --primera-vez"
