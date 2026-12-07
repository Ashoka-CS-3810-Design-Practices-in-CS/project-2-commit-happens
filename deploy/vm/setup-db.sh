#!/bin/bash
# Creates the PostgreSQL role/database and the app's .env (run once, as root).
set -euo pipefail
APP=/home/hosting/ashoka-catalogiq
mkdir -p "$APP"
chown hosting:hosting "$APP"

if [ -f "$APP/.env" ]; then
  echo ".env already exists; leaving it alone"
  exit 0
fi

DBPASS=$(openssl rand -hex 24)
SECRET=$(openssl rand -hex 32)
DEMO=$(openssl rand -hex 6)

if ! sudo -u postgres psql -qtAc "SELECT 1 FROM pg_roles WHERE rolname='catalogiq'" | grep -q 1; then
  sudo -u postgres psql -q -c "CREATE ROLE catalogiq LOGIN PASSWORD '${DBPASS}'"
else
  sudo -u postgres psql -q -c "ALTER ROLE catalogiq PASSWORD '${DBPASS}'"
fi
if ! sudo -u postgres psql -qtAc "SELECT 1 FROM pg_database WHERE datname='ashoka_catalogiq'" | grep -q 1; then
  sudo -u postgres createdb -O catalogiq ashoka_catalogiq
fi

umask 077
cat > "$APP/.env" <<EOF
NODE_ENV=production
PORT=3000
# Only nginx on this machine talks to the app.
HOST=127.0.0.1
DATABASE_URL=postgres://catalogiq:${DBPASS}@127.0.0.1:5432/ashoka_catalogiq
DB_SSL=false
SESSION_SECRET=${SECRET}
ALLOWED_EMAIL_DOMAIN=ashoka.edu.in
# Served over plain HTTP until a domain and TLS certificate are added.
SECURE_COOKIES=false
STORAGE_DRIVER=local
LOCAL_STORAGE_DIR=${APP}/var/storage
MAIL_DRIVER=console
JOBS_DRIVER=inprocess
SEED_PASSWORD=${DEMO}
EOF
chown hosting:hosting "$APP/.env"
chmod 600 "$APP/.env"
echo "created role, database and $APP/.env"
