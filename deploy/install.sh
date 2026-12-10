#!/bin/bash
# Installs / updates LeadGen on the VPS. Safe to re-run.
# Touches only: /root/leadgen, container leadgen-mongo (+ volume leadgen-mongo-data), PM2 process "leadgen",
# nginx site "leadgen", /root/leadgen-backups and one crontab line. Nothing else.
set -euo pipefail
APP=/root/leadgen
cd "$APP"

echo "== 1. LeadGen's own MongoDB (separate container, localhost only, memory-capped)"
if ! docker ps -a --format '{{.Names}}' | grep -qx leadgen-mongo; then
  MONGO_PASS=$(openssl rand -hex 24)
  echo "$MONGO_PASS" > "$APP/.mongo-pass" && chmod 600 "$APP/.mongo-pass"
  # mongo:latest is already on this server (used by the other containers), so nothing is pulled or changed for them.
  docker run -d --name leadgen-mongo --restart unless-stopped \
    -p 127.0.0.1:27019:27017 -v leadgen-mongo-data:/data/db \
    --memory 768m \
    -e MONGO_INITDB_ROOT_USERNAME=leadgen -e MONGO_INITDB_ROOT_PASSWORD="$MONGO_PASS" \
    mongo:latest --wiredTigerCacheSizeGB 0.25
  echo "created leadgen-mongo"
else
  echo "leadgen-mongo already exists"
fi
MONGO_PASS=$(cat "$APP/.mongo-pass")

echo "== 2. Settings (server/.env, created once, chmod 600)"
if [ ! -f "$APP/server/.env" ]; then
  cat > "$APP/server/.env" <<EOF
PORT=5200
HOST=127.0.0.1
SEARCH_HELPER_PORT=5201
MONGO_URI=mongodb://leadgen:${MONGO_PASS}@127.0.0.1:27019/leadgen?authSource=admin
JWT_SECRET=$(openssl rand -hex 48)
ENCRYPTION_KEY=$(openssl rand -hex 32)
ADMIN_EMAIL=${ADMIN_EMAIL}
ADMIN_PASSWORD=${ADMIN_PASSWORD}
QUOTA_TIME_ZONE=Europe/Berlin
DEFAULT_DAILY_QUOTA=500
# Sized to share the server with other apps
MAPS_TABS=3
ENRICH_CONCURRENCY=10
FREE_SEARCH_CONCURRENCY=3
# Outbound port 25 is blocked by the hosting provider, so mailbox checks can't run here
SMTP_VERIFY=false
EOF
  chmod 600 "$APP/server/.env"
  echo "created server/.env"
else
  echo "server/.env kept"
fi

echo "== 3. Node packages + browser"
cd "$APP/server"
npm ci --omit=dev --no-audit --no-fund
npx playwright install chromium

echo "== 4. Free LinkedIn search helper (Python venv inside $APP only)"
[ -d py/.venv ] || python3 -m venv py/.venv
py/.venv/bin/pip install -q --upgrade ddgs

echo "== 5. Wait for MongoDB"
for i in $(seq 1 30); do
  docker exec leadgen-mongo mongosh --quiet -u leadgen -p "$MONGO_PASS" --authenticationDatabase admin --eval 'db.runCommand({ping:1}).ok' 2>/dev/null | grep -q 1 && break
  sleep 2
done

echo "== 6. PM2 process 'leadgen' (only this process is started/restarted)"
if pm2 describe leadgen >/dev/null 2>&1; then
  pm2 restart leadgen --update-env
else
  pm2 start src/index.js --name leadgen --cwd "$APP/server" --max-memory-restart 1500M --time
fi
# pm2 save is a separate, checked step (it rewrites the boot list for every app on this server).

echo "== 7. Backups (LeadGen DB only)"
install -m 700 "$APP/deploy/leadgen-backup.sh" /root/leadgen-backup.sh
crontab -l > "/root/crontab.bak-$(date +%Y%m%d%H%M%S)" 2>/dev/null || true
( crontab -l 2>/dev/null | grep -v 'leadgen-backup.sh' ; echo '10 4 * * * /root/leadgen-backup.sh >> /root/leadgen-backups.log 2>&1' ) | crontab -

echo "== done"
