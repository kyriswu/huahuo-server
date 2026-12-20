#!/bin/bash
set -euo pipefail

# Read the Kubernetes Secret only inside the container. Do not pass the
# password as a command argument or include it in logs.
export MYSQL_PWD
MYSQL_PWD=$(cat /run/huahuo-manticore-secret/admin-password)
# The official image ships [mysql] table in its client configuration. Ignore
# defaults so automated verification receives stable, headerless batch output.
exec mysql --no-defaults --protocol=TCP --ssl-mode=DISABLED --host=127.0.0.1 --port=9306 \
  --user=admin --connect-timeout=2 --batch --raw --skip-column-names "$@"
