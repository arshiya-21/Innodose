#!/usr/bin/env bash
# Inodose — installation on the Raspberry Pi gateway.
#
# Uses the EXISTING MariaDB database on the gateway (the one the machine's data logger writes to):
#     database "innodose", user "innodose"   (same as:  sudo mariadb -u innodose -p innodose)
# The script asks for that user's password.
#
#   Usage (inside the unzipped inodose folder):   sudo bash install-raspberry-pi.sh
#
# What it does (safe to run again — it keeps all data):
#   1. installs Node.js 20 and Python (MariaDB is installed only if it is missing)
#   2. asks for the MariaDB password and checks the login
#   3. backs up the existing database before anything changes
#   4. installs the PLC library (pycomm3) in a private Python environment
#   5. writes the settings file .env
#   6. installs the "inodose" service (starts at boot, restarts if it stops) and a daily database backup
#   7. checks that the application answers and prints the address to open
# It does not change the network, the timezone or the MariaDB server settings.
#
# Optional:  sudo DB_NAME=innodose DB_USER=innodose PORT=5173 bash install-raspberry-pi.sh
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Please run with sudo:   sudo bash install-raspberry-pi.sh"; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-5173}"
DB_NAME="${DB_NAME:-innodose}"
DB_USER="${DB_USER:-innodose}"
DB_HOST="127.0.0.1"
PLANT_TZ="${PLANT_TZ:-Asia/Kolkata}"
SKIP_SERVICE="${SKIP_SERVICE:-0}"   # 1 = do not install the systemd service (used for testing in containers)
BACKUP_DIR=/var/backups/inodose
step() { echo; echo "==> $*"; }
fail() { echo; echo "ERROR: $*"; exit 1; }

[ -f "$DIR/server.mjs" ] || fail "server.mjs not found. Run this script from inside the unzipped inodose folder."

step "1/7 Installing Node.js and Python"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg python3 python3-venv python3-pip
command -v mariadb >/dev/null 2>&1 || apt-get install -y mariadb-server
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]; then
  echo "Node.js $(node -v) already installed."
else
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "Node.js $(node -v)"
# make sure the database server is running (it is not restarted if it already runs)
if ! mariadb-admin ping >/dev/null 2>&1 && ! mariadb-admin -h "$DB_HOST" ping >/dev/null 2>&1; then
  (systemctl start mariadb 2>/dev/null || service mariadb start) || true
  sleep 3
fi

step "2/7 MariaDB login (database '$DB_NAME', user '$DB_USER')"
# Re-use the password of an earlier run, otherwise ask for it.
DB_PASS="${DB_PASS:-}"
if [ -z "$DB_PASS" ] && [ -f "$DIR/.env" ] && grep -q '^MYSQL_PASSWORD=' "$DIR/.env"; then
  DB_PASS="$(grep '^MYSQL_PASSWORD=' "$DIR/.env" | head -1 | cut -d= -f2-)"
fi
CNF="$(mktemp)"; chmod 600 "$CNF"; trap 'rm -f "$CNF"' EXIT
write_cnf() { printf '[client]\nuser=%s\npassword="%s"\nhost=%s\n' "$DB_USER" "$DB_PASS" "$DB_HOST" > "$CNF"; }
db_ok() { write_cnf; mariadb --defaults-extra-file="$CNF" "$DB_NAME" -e 'SELECT 1' >/dev/null 2>&1; }
if [ -z "$DB_PASS" ] || ! db_ok; then
  for i in 1 2 3; do
    read -r -s -p "Enter the MariaDB password for user '$DB_USER': " DB_PASS < /dev/tty; echo
    db_ok && break
    echo "Login failed (wrong password, or user/database not found)."
    [ "$i" = 3 ] && fail "Could not log in to MariaDB as '$DB_USER' on database '$DB_NAME'. Check with:  sudo mariadb -u $DB_USER -p $DB_NAME"
  done
fi
echo "MariaDB login OK."

step "3/7 Backing up the existing database (before any change)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"   # backups contain user logins: root only
BEFORE="$BACKUP_DIR/$DB_NAME-before-install-$(date +%Y%m%d-%H%M%S).sql.gz"
mariadb-dump --defaults-extra-file="$CNF" --single-transaction "$DB_NAME" | gzip > "$BEFORE" \
  || fail "Backup failed — nothing was changed. Check that user '$DB_USER' may read all tables."
echo "Backup saved: $BEFORE"

step "4/7 Installing the PLC library (pycomm3)"
python3 -m venv "$DIR/.venv"
"$DIR/.venv/bin/pip" install --quiet --upgrade pip
"$DIR/.venv/bin/pip" install --quiet -r "$DIR/tools/requirements.txt"
"$DIR/.venv/bin/python" -c "import pycomm3; print('pycomm3', pycomm3.__version__)"

step "5/7 Writing settings (.env)"
cat > "$DIR/.env" <<EOF
# Written by install-raspberry-pi.sh. Restart the service after any change:  sudo systemctl restart inodose
PORT=$PORT
ADMIN_DRIVER=mysql
MYSQL_HOST=$DB_HOST
MYSQL_PORT=3306
MYSQL_USER=$DB_USER
MYSQL_PASSWORD=$DB_PASS
MYSQL_DATABASE=$DB_NAME
MYSQL_DATA_DATABASE=$DB_NAME
PYTHON_BIN=$DIR/.venv/bin/python
PLANT_TZ=$PLANT_TZ
DESKTOP_SHORTCUT=off
EOF
chmod 600 "$DIR/.env"

step "6/7 Installing the service and the daily backup"
# login file for the nightly backup (readable by root only)
printf '[client]\nuser=%s\npassword="%s"\nhost=%s\n' "$DB_USER" "$DB_PASS" "$DB_HOST" > /etc/inodose-backup.cnf
chmod 600 /etc/inodose-backup.cnf
cat > /etc/cron.d/inodose-backup <<EOF
# Inodose: daily database backup at 02:00, keeps 14 days.
0 2 * * * root mariadb-dump --defaults-extra-file=/etc/inodose-backup.cnf --single-transaction $DB_NAME | gzip > $BACKUP_DIR/$DB_NAME-\$(date +\%F).sql.gz && find $BACKUP_DIR -name '$DB_NAME-20*.sql.gz' -mtime +14 -delete
EOF
chmod 644 /etc/cron.d/inodose-backup
echo "Daily backup at 02:00 → $BACKUP_DIR (14 days kept)."
if [ "$SKIP_SERVICE" = "1" ]; then
  echo "SKIP_SERVICE=1: not installing the service. Start by hand with:  cd $DIR && node server.mjs"
else
  bash "$DIR/install-service-linux.sh"
  systemctl restart inodose
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow "$PORT/tcp" >/dev/null && echo "Firewall: port $PORT opened."
  fi
fi

step "7/7 Checking the application"
if [ "$SKIP_SERVICE" != "1" ]; then
  ok=0
  for i in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then ok=1; break; fi
    sleep 2
  done
  [ "$ok" = "1" ] || fail "The application did not answer on port $PORT. Look at:  sudo journalctl -u inodose -n 100"
  sleep 3
  if journalctl -u inodose -n 200 --no-pager 2>/dev/null | grep -qiE "MySQL init failed|migration failed"; then
    fail "Inodose could not prepare the database. Send us:  sudo journalctl -u inodose -n 100
       Your data is safe; the backup is $BEFORE"
  fi
  echo "Application is running."
fi

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
cat <<EOF

=====================================================================
 Inodose is installed.

 Open in a browser:   http://${IP:-<gateway-ip>}:$PORT/
 Login:               inodose  /  inodose@2026

 Database backup before install:  $BEFORE
=====================================================================
EOF
