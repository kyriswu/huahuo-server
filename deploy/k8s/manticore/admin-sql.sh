#!/bin/bash
set -euo pipefail

# Read the Kubernetes Secret only inside the container. Do not pass the
# password as a command argument or include it in logs.
export MYSQL_PWD
MYSQL_PWD=$(cat /run/huahuo-manticore-secret/admin-password)
exec mysql --protocol=TCP --ssl-mode=DISABLED --host=127.0.0.1 --port=9306 \
  --user=admin --connect-timeout=2 --batch --skip-column-names "$@"
