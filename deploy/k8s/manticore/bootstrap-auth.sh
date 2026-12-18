#!/bin/bash
set -euo pipefail
config=/etc/huahuo-manticore/manticore.conf
sql=/etc/huahuo-manticore/admin-sql.sh
password=$(cat /run/huahuo-manticore-secret/admin-password)
for ((attempt=0; attempt<45; attempt++)); do
  if bash "$sql" -e 'SELECT 1' >/dev/null 2>&1; then
    exit 0
  fi
  # searchd itself refuses to bootstrap a non-empty authentication store.
  # Run as its user so auth.json belongs to the daemon, including on restart.
  if [[ -e /var/run/manticore/searchd.pid ]]; then
    printf 'admin\n%s\n%s\n' "$password" "$password" |
      gosu manticore searchd --config "$config" --auth-non-interactive >/dev/null 2>&1 || true
  fi
  sleep 2
done
echo 'Manticore administrator authentication did not become ready.' >&2
exit 1
