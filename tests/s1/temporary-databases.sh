#!/usr/bin/env bash
# This process owns both daemons. EOF on stdin also tears them down if the parent dies.
set -euo pipefail
umask 077
for tool in mysqld mysqladmin redis-server redis-cli; do
  command -v "$tool" >/dev/null || { echo "缺少 $tool" >&2; exit 2; }
done
read -r db cache password root_password
[[ "$db" =~ ^[0-9]+$ && "$cache" =~ ^[0-9]+$ && "$password" =~ ^[a-f0-9]{48}$ && "$root_password" =~ ^[a-f0-9]{48}$ ]]
# Prefer RAM for the short-lived data files. Keep room for initialization and
# the two daemons, and fall back to /tmp on small hosts and on macOS.
parent=/tmp
if [[ -w /dev/shm && -r /proc/meminfo ]] &&
    df -Pk /dev/shm | awk 'NR==2 && $4>=524288 { ok=1 } END { exit !ok }' &&
    awk '$1=="MemAvailable:" && $2>=1048576 { ok=1 } END { exit !ok }' /proc/meminfo; then
  parent=/dev/shm
fi
folder=$(mktemp -d "$parent/closechat-wizard.XXXXXXXX")
cleanup() {
  trap - EXIT
  trap '' HUP INT TERM
  for pid in ${redis_pid:-} ${mysql_pid:-}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  cd /
  if [[ "${folder%/*}" == "$parent" && "${folder##*/}" =~ ^closechat-wizard\.[[:alnum:]]{8}$ && ! -L "$folder" ]]; then
    rm -rf -- "$folder"
    [[ ! -e "$folder" ]] && printf 'cleaned\n'
  fi
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
printf 'created %s\n' "$folder"
cd "$folder"
base=(--no-defaults --datadir="$folder/data" --tmpdir="$folder" --log-error="$folder/mysql.log" --secure-file-priv=NULL)
mysqld "${base[@]}" --initialize-insecure
cat > init.sql <<SQL
ALTER USER 'root'@'localhost' IDENTIFIED BY '$root_password';
CREATE USER 'fixture'@'127.0.0.1' IDENTIFIED BY '$password';
SQL
printf "CREATE DATABASE closechat_test;\nGRANT ALL PRIVILEGES ON closechat_test.* TO 'fixture'@'127.0.0.1';\n" >> init.sql
mysqld "${base[@]}" --socket="$folder/mysql.sock" --pid-file="$folder/mysql.pid" --mysqlx=OFF \
  --bind-address=127.0.0.1 --port="$db" --init-file="$folder/init.sql" --skip-log-bin --innodb-buffer-pool-size=32M &
mysql_pid=$!
redis-server --bind 127.0.0.1 --port "$cache" --dir "$folder" --save '' --appendonly no --logfile "$folder/redis.log" &
redis_pid=$!
for ((n=0; n<120; n++)); do
  kill -0 "$mysql_pid" "$redis_pid"
  if MYSQL_PWD="$password" mysqladmin --no-defaults --protocol=tcp -h127.0.0.1 -P"$db" -ufixture status >/dev/null 2>&1 &&
      [[ "$(redis-cli -h 127.0.0.1 -p "$cache" -n 15 INFO server)" == *"process_id:$redis_pid"$'\r'* ]]; then
    rm -f -- "$folder/init.sql"
    printf 'ready\n'
    read -r _ || true
    exit 0
  fi
  sleep .25
done
echo '临时 MySQL 或 Redis 未就绪。请核对版本、端口和临时目录权限。' >&2
exit 1
