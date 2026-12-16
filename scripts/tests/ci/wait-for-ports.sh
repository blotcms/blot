#!/bin/bash
#
# Waits until OpenResty could bind :80 and :443 (TCP, and UDP 443 for QUIC) on
# the host, and says what holds them while it can't. The CI jobs that start
# OpenResty on the host network (app-e2e, unit-image's smoke test, the
# unit-deploy and swap-load e2e jobs) run this just before, and `show` in their
# logs step, because since December 2026 OpenResty has sometimes failed at start
# with "bind() to 0.0.0.0:443 failed (98: Address in use)" on a fresh runner
# where none of the job's own containers listens on :443.
#
#   scripts/tests/ci/wait-for-ports.sh [seconds]   wait, 120 by default, then fail
#   scripts/tests/ci/wait-for-ports.sh show        print what holds the ports
#
# The test is a real bind as root with SO_REUSEADDR, as nginx binds, so it also
# catches a connection whose local port is 443, which `ss -l` would not list.
set -uo pipefail

TCP_PORTS="80 443"
UDP_PORTS="443"

SUDO=""
if [ "$(id -u)" != 0 ]; then
  SUDO="sudo -n"
fi

# Prints the ports that can't be bound now, as tcp/80 udp/443, or nothing
busy() {
  $SUDO python3 - "$TCP_PORTS" "$UDP_PORTS" << 'EOF'
import socket, sys
busy = []
for kind, name, ports in ((socket.SOCK_STREAM, "tcp", sys.argv[1]), (socket.SOCK_DGRAM, "udp", sys.argv[2])):
    for port in ports.split():
        s = socket.socket(socket.AF_INET, kind)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("0.0.0.0", int(port)))
        except OSError as e:
            busy.append("%s/%s (%s)" % (name, port, e.strerror))
        finally:
            s.close()
print(" ".join(busy))
EOF
}

show() {
  local filter="( sport = :80 or sport = :443 )"
  echo "--- sockets on :80 and :443"
  $SUDO ss -tanupe "$filter" 2>&1 || ss -tanu "$filter" 2>&1
  local pids
  pids=$($SUDO ss -tanup "$filter" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u)
  if [ -n "$pids" ]; then
    echo "--- their processes"
    # shellcheck disable=SC2086
    ps -o pid,ppid,user,lstart,args -p "$(echo $pids | tr ' ' ,)" 2>&1
    for pid in $pids; do
      echo "pid $pid cgroup: $(cat "/proc/$pid/cgroup" 2>/dev/null | tail -1)"
    done
  fi
  echo "--- containers"
  docker ps -a --format '{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Networks}}' 2>&1
}

if [ "${1:-}" = show ]; then
  show
  exit 0
fi

timeout="${1:-120}"
SECONDS=0
held="$(busy)"
[ -z "$held" ] && exit 0

echo "::warning::$held can't be bound yet: waiting up to ${timeout}s for it to be free"
show
shown=$SECONDS
while [ "$SECONDS" -lt "$timeout" ]; do
  sleep 1
  held="$(busy)"
  if [ -z "$held" ]; then
    echo "the ports were free after ${SECONDS}s"
    exit 0
  fi
  if [ $((SECONDS - shown)) -ge 15 ]; then
    echo "still held after ${SECONDS}s: $held"
    show
    shown=$SECONDS
  fi
done

echo "::error::$held was still held after ${timeout}s, so OpenResty could not start"
show
exit 1
