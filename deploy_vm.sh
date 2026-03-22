#!/bin/bash
# Deploy StickersYa a la VM local (upz@172.29.160.188)
# Uso: bash deploy_vm.sh [--full] [--restart-only]
#   --full          : copia TODO (codigo + stickers + auth_info). Primera vez.
#   --restart-only  : solo reinicia el contenedor (sin copiar nada)
#   (sin flag)      : copia codigo y reinicia (deploy normal)

VM_USER="upz"
VM_IP="172.29.160.188"
VM_DIR="~/stickersya"
LOCAL_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "=============================="
echo "  Deploy StickersYa → VM"
echo "  $VM_USER@$VM_IP:$VM_DIR"
echo "=============================="

# --- Solo reiniciar ---
if [[ "$1" == "--restart-only" ]]; then
    echo "[→] Reiniciando contenedor..."
    ssh $VM_USER@$VM_IP "cd $VM_DIR && docker compose restart stickersya-bot"
    echo "[✓] Listo."
    exit 0
fi

# --- Crear directorio en VM si no existe ---
echo "[1/5] Creando directorio en VM..."
ssh $VM_USER@$VM_IP "mkdir -p $VM_DIR/public $VM_DIR/auth_info"

# --- Copiar código fuente ---
echo "[2/5] Copiando código fuente..."
scp -r "$LOCAL_DIR/src" $VM_USER@$VM_IP:$VM_DIR/
scp "$LOCAL_DIR/package.json" $VM_USER@$VM_IP:$VM_DIR/
scp "$LOCAL_DIR/package-lock.json" $VM_USER@$VM_IP:$VM_DIR/
scp "$LOCAL_DIR/Dockerfile" $VM_USER@$VM_IP:$VM_DIR/
scp "$LOCAL_DIR/docker-compose.yml" $VM_USER@$VM_IP:$VM_DIR/

# --- Copiar .env ---
echo "[3/5] Copiando .env..."
scp "$LOCAL_DIR/.env" $VM_USER@$VM_IP:$VM_DIR/

# --- Copiar archivos persistentes (solo en --full) ---
if [[ "$1" == "--full" ]]; then
    echo "[4/5] Copiando stickers y sesión WhatsApp (puede tardar)..."
    scp -r "$LOCAL_DIR/auth_info/." $VM_USER@$VM_IP:$VM_DIR/auth_info/
    # Solo copiar .webp para no llenar con temporales
    scp "$LOCAL_DIR"/public/*.webp $VM_USER@$VM_IP:$VM_DIR/public/ 2>/dev/null || echo "  (sin stickers previos que copiar)"
else
    echo "[4/5] Saltando stickers/auth (usa --full para la primera vez)"
fi

# --- Build y levantar en VM ---
echo "[5/5] Build y deploy en VM..."
ssh $VM_USER@$VM_IP "cd $VM_DIR && docker compose build --no-cache stickersya-bot && docker compose up -d stickersya-bot"

echo ""
echo "=============================="
echo "  ✓ Deploy completado"
echo "  Logs: ssh $VM_USER@$VM_IP 'docker logs -f stickersya-bot'"
echo "=============================="
