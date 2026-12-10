#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  api)
    curl -fsS --max-time 8 https://test-api.hzkeyouxiang.cn/health/ready |
      jq -se 'length == 1 and (.[0] | .success == true and .data.service == "api-server" and .data.status == "ready")' >/dev/null
    ;;
  h5)
    curl -fsS --max-time 8 https://h5-test.hzkeyouxiang.cn/health/ready |
      jq -se 'length == 1 and (.[0] | .success == true and .data.service == "h5" and .data.status == "ready")' >/dev/null
    page=$(mktemp)
    trap 'rm -f -- "$page"' EXIT
    curl -fsS --max-time 8 https://h5-test.hzkeyouxiang.cn/ -o "$page"
    test -s "$page"
    ;;
  *) exit 2 ;;
esac
