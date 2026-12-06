#!/usr/bin/env bash
# TEMPORARY: repeats run-lanes.sh's lane setup to catch a lane whose MinIO
# never answers. Not for merging.
set -uo pipefail
set -a; . "$(dirname "$0")/../../../config/versions.env"; set +a
REDIS_IMAGE="redis:${REDIS_VERSION}"
ITERATIONS="${ITERATIONS:-40}"
LANES="${LANES_N:-3}"
PROBE=busybox:1.36

docker pull -q "$REDIS_IMAGE" > /dev/null &
docker pull -q "$MINIO_IMAGE" > /dev/null &
docker pull -q "$PROBE" > /dev/null &
wait
docker version --format 'docker {{.Server.Version}}'

start_lane() {
  local lane=$1
  docker network create "lane-$lane" > /dev/null
  docker run -d --name "lane-$lane-redis" --network "lane-$lane" "$REDIS_IMAGE" > /dev/null
  docker run -d --name "lane-$lane-minio" --network "lane-$lane" --user root \
    -e MINIO_ROOT_USER=blot-test -e MINIO_ROOT_PASSWORD=blot-test-secret \
    "$MINIO_IMAGE" server /data --address :9000 > /dev/null
  for i in $(seq 1 30); do
    docker exec "lane-$lane-redis" redis-cli ping > /dev/null 2>&1 && return 0
    sleep 1
  done
  echo "lane $lane: Redis did not start"
}

diagnose() {
  local lane=$1
  echo "::group::DIAG lane $lane"
  docker ps -a --format '{{.Names}} {{.Status}}' | grep "lane-$lane"
  docker inspect "lane-$lane-minio" --format 'state={{json .State}} nets={{json .NetworkSettings.Networks}}'
  docker logs "lane-$lane-minio" 2>&1 | tail -40
  docker network inspect "lane-$lane" --format '{{json .IPAM}} {{json .Containers}}'
  docker run --rm --network "lane-$lane" "$PROBE" nslookup "lane-$lane-minio" 2>&1
  ip=$(docker inspect "lane-$lane-minio" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
  docker run --rm --network "lane-$lane" "$PROBE" ping -c 2 -W 2 "$ip" 2>&1
  docker run --rm --network "lane-$lane" "$PROBE" wget -q -O- -T 3 "http://$ip:9000/minio/health/live" 2>&1 && echo "by IP: ok"
  docker exec "lane-$lane-minio" sh -c 'wget -q -O- -T 3 http://127.0.0.1:9000/minio/health/live && echo inside: ok; netstat -ltn 2>/dev/null || ss -ltn' 2>&1
  ip -br link | grep -E "^(br-|veth)" | head -20
  echo "::endgroup::"
}

probe_lane() {
  local lane=$1 start ok=0
  start=$(date +%s)
  while [ $(( $(date +%s) - start )) -lt 60 ]; do
    if docker run --rm --network "lane-$lane" "$PROBE" \
      wget -q -O /dev/null -T 3 "http://lane-$lane-minio:9000/minio/health/live" > /dev/null 2>&1; then
      ok=1; break
    fi
    sleep 1
  done
  if [ "$ok" = 1 ]; then
    echo "$(( $(date +%s) - start ))" > "$TMP/ready-$lane"
  else
    echo "FAIL iteration $ITER lane $lane: MinIO not reachable in 60s"
    diagnose "$lane"
    echo fail > "$TMP/ready-$lane"
  fi
}

TMP=$(mktemp -d)
fails=0
for ITER in $(seq 1 "$ITERATIONS"); do
  for lane in $(seq 0 $((LANES - 1))); do start_lane "$lane" & done
  wait
  # Load like the test containers starting at once
  for c in 1 2 3 4; do timeout 8 sh -c 'while :; do :; done' & done
  for lane in $(seq 0 $((LANES - 1))); do probe_lane "$lane" & done
  wait
  line="iteration $ITER:"
  for lane in $(seq 0 $((LANES - 1))); do
    r=$(cat "$TMP/ready-$lane")
    [ "$r" = fail ] && fails=$((fails + 1))
    line="$line lane$lane=$r"
  done
  echo "$line"
  for lane in $(seq 0 $((LANES - 1))); do
    docker rm -f "lane-$lane-redis" "lane-$lane-minio" > /dev/null 2>&1
    docker network rm "lane-$lane" > /dev/null 2>&1
  done
done
echo "MinIO unreachable in $fails of $((ITERATIONS * LANES)) lane setups"
[ "$fails" = 0 ]
