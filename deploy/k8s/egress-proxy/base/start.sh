#!/bin/sh
set -eu
umask 077

# Never fall back to a wildcard listener when the node address is missing.
case "${NODE_IP:-}" in
  ""|*[!0-9.]*|0.0.0.0)
    printf '%s\n' 'An IPv4 node address is required for the proxy listener.' >&2
    exit 1
    ;;
esac
case "$NODE_IP" in
  *.*.*.*) ;;
  *)
    printf '%s\n' 'An IPv4 node address is required for the proxy listener.' >&2
    exit 1
    ;;
esac
invalid_exception() {
  printf '%s\n' 'CONNECT exceptions must contain an exact DNS hostname and a port from 1 to 65535.' >&2
  exit 1
}
{
  cat /etc/egress-proxy/proxy.cfg
  while read -r cidr || [ -n "$cidr" ]; do
    case "$cidr" in
      ""|\#*) continue ;;
      *[!0-9./]*)
        printf '%s\n' 'Client entries must be IPv4 CIDRs.' >&2
        exit 1
        ;;
    esac
    printf 'allow * %s * 443 HTTP_CONNECT\n' "$cidr"
    while read -r host port extra || [ -n "$host" ]; do
      case "$host" in
        ""|\#*) continue ;;
        *[!a-z0-9.-]*|.*|*.|*..*) invalid_exception ;;
      esac
      case "$host" in
        *.*) ;;
        *) invalid_exception ;;
      esac
      case "$host" in
        *[a-z]*) ;;
        *) invalid_exception ;;
      esac
      case "$port" in
        ""|*[!0-9]*|0*|??????*) invalid_exception ;;
      esac
      [ -z "$extra" ] && [ "$port" -le 65535 ] || invalid_exception
      printf 'allow * %s %s %s HTTP_CONNECT\n' "$cidr" "$host" "$port"
    done < /etc/egress-proxy/connect-exceptions.txt
  done < /etc/egress-proxy/clients.txt
  printf 'deny *\nproxy -4 -p3128 -i%s\n' "$NODE_IP"
} > /tmp/egress-proxy.cfg
# BusyBox ash remains PID 1 to reap adopted children from exec probes.
# Forward shutdown to the foreground proxy and wait for it to exit.
/bin/3proxy /tmp/egress-proxy.cfg &
proxy_pid=$!
stop_proxy() {
  trap '' TERM INT
  kill -TERM "$proxy_pid" 2>/dev/null || :
  wait "$proxy_pid" || :
  exit 0
}
trap stop_proxy TERM INT
wait "$proxy_pid"
