#!/usr/bin/env bash
# Brings up the app-e2e stack (the compose file in $E2E_COMPOSE_FILE) and says
# why when it doesn't come up.
#
# The proxy binds :80 and :443 on the runner's host network. A start has
# failed now and then with "bind() to 0.0.0.0:443 failed (98: Address in use)"
# (or OpenResty's "still could not bind()"), and the compose error alone,
# "container ... exited (1)", doesn't say what held the port. So:
#   1. before starting, wait up to 30 s for :80 and :443 to be free, printing
#      what holds them;
#   2. if the start fails, print what holds the ports, every container's state
#      and its logs;
#   3. tear the stack down and try once more, since a port held for a moment
#      by something outside the stack is not what this job checks. A second
#      failure fails the step.
set -u

compose=(docker compose -f "${E2E_COMPOSE_FILE:?set E2E_COMPOSE_FILE}")
wait_timeout="${E2E_WAIT_TIMEOUT:-420}"

# Listening TCP and UDP sockets on :80 and :443, with their processes.
holders() {
  sudo ss -H -tulpn 2>/dev/null | awk '$5 ~ /:(80|443)$/'
}

wait_for_ports() {
  local i
  for i in $(seq 1 30); do
    [ -z "$(holders)" ] && return 0
    [ "$i" = 1 ] && echo "Waiting for :80 and :443 to be free, held by:"
    holders
    sleep 1
  done
  echo "::warning:::80 or :443 is still held after 30s, starting anyway"
  return 1
}

diagnose() {
  echo "::group::Why the stack did not start"
  echo "--- sockets on :80 and :443"
  holders || true
  echo "--- every listening socket"
  sudo ss -tulpn 2>/dev/null || true
  echo "--- ip_local_port_range"
  cat /proc/sys/net/ipv4/ip_local_port_range || true
  echo "--- docker ps -a"
  docker ps -a --no-trunc --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' || true
  local c
  for c in $("${compose[@]}" ps -a -q 2>/dev/null); do
    echo "--- $(docker inspect -f '{{.Name}}: {{.State.Status}}, exit code {{.State.ExitCode}}, oom killed {{.State.OOMKilled}}, started {{.State.StartedAt}}, finished {{.State.FinishedAt}}' "$c")"
    docker logs --tail 200 "$c" 2>&1 || true
  done
  echo "--- OpenResty's own log files (the unit writes them to files)"
  # docker cp, not exec: it also reads a unit whose supervisor has stopped it,
  # and this runs before the teardown removes the container
  if [ "${E2E_UNIT:-}" = true ]; then
    local app
    app=$("${compose[@]}" ps -a -q app 2>/dev/null | head -n 1)
    if [ -n "$app" ]; then
      docker cp "$app:/var/log/openresty/error.log" - 2>/dev/null | tar -xO 2>/dev/null | tail -n 60 || true
    fi
  fi
  echo "::endgroup::"
}

wait_for_ports || true

if "${compose[@]}" up -d --wait --wait-timeout "$wait_timeout"; then
  exit 0
fi

echo "::warning::The stack did not start; diagnostics follow, then one more attempt"
diagnose
"${compose[@]}" down -v || true
wait_for_ports || true

if "${compose[@]}" up -d --wait --wait-timeout "$wait_timeout"; then
  echo "::warning::The stack started on the second attempt; see the diagnostics of the first"
  exit 0
fi

echo "::error::The stack did not start on the second attempt either"
diagnose
exit 1
