#!/usr/bin/env bash
set -euo pipefail

case "${2:-test}" in
  test) api=test-api.hzkeyouxiang.cn; web=web-test.hzkeyouxiang.cn; h5=h5-test.hzkeyouxiang.cn ;;
  production) api=api.huahuoai.net; web=huahuoai.net; h5=h5.huahuoai.net ;;
  *) exit 2 ;;
esac

case "$1" in
  api)
    curl -fsS --max-time 8 "https://$api/health/ready" |
      jq -se 'length == 1 and (.[0] | .success == true and .data.service == "api-server" and .data.status == "ready")' >/dev/null
    ;;
  h5|web)
    if [[ "$1" == web ]]; then host=$web; service=huahuo-web; else host=$h5; service=h5; fi
    curl -fsS --max-time 8 "https://$host/health/ready" |
      jq -se --arg service "$service" 'length == 1 and (.[0] | .success == true and .data.service == $service and .data.status == "ready")' >/dev/null
    page=$(mktemp)
    trap 'rm -f -- "$page"' EXIT
    [[ "$(curl -fsS --max-time 8 --max-filesize 4194304 "https://$host/" -o "$page" -w '%{http_code}')" == 200 ]]
    # Vite's module entry must exist at the same public origin.
    asset=$(python3 - "$page" <<'PYTHON'
import re
import sys
from pathlib import Path

page = Path(sys.argv[1]).read_text(encoding="utf-8")
match = re.search(r'<script\s+[^>]*\btype="module"[^>]*\bsrc="(/assets/[A-Za-z0-9_.-]+\.js)"', page)
if not match:
    sys.exit(1)
print(match.group(1))
PYTHON
    )
    response=$(curl -fsS --max-time 8 --max-filesize 16777216 "https://$host$asset" -o "$page" -w '%{http_code} %{content_type}')
    [[ "$response" =~ ^200\ (application|text)/(javascript|ecmascript)([[:space:];].*)?$ ]]
    test -s "$page"
    ;;
  *) exit 2 ;;
esac
