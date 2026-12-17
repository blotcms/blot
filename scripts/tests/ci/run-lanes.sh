#!/usr/bin/env bash
# Runs one CI test job's lanes in parallel on this runner (see plan.js for how
# the lanes are chosen and .github/workflows/node.yml for the job).
#
# A lane is a sequence of test runner processes, each running some of one
# suite's spec files, and gets everything a process expects to have to
# itself: its own Docker network, Redis (the runner refuses to start against
# a non-empty database) and MinIO, its own copy of the working tree (some
# specs write into app/; an overlay of the checkout), and its own
# network namespace (the test servers listen on fixed ports). A lane's
# processes run one after another, each in a fresh container against a
# flushed Redis.
#
# Env: LANES (JSON from plan.js --runner: [[{suite, part, files}, ...], ...]),
# IMAGE_TAG, and the BLOT_STRIPE_* secrets. With COVERAGE=1 (the nightly run)
# Node writes V8 coverage for every process and thread (NODE_V8_COVERAGE), which
# is pruned to app/ and collected in ./.v8-coverage. Writes per-file seconds
# to ./.test-timings/<job>.json (for timings.json) and a table to
# $GITHUB_STEP_SUMMARY. Exits non-zero if any process failed.
set -uo pipefail

# REDIS_VERSION and MINIO_IMAGE come from config/versions.env
set -a; . "$(dirname "$0")/../../../config/versions.env"; set +a
REDIS_IMAGE="redis:${REDIS_VERSION}"
# A spec that starves the event loop stops Jasmine's own timeout firing, so
# cap each process rather than hold the runner.
PROCESS_TIMEOUT="${PROCESS_TIMEOUT:-12m}"

# V8 coverage covers ES modules (the macserver) and child processes, which nyc's
# require hook never saw, and needs no instrumentation. Only the nightly run
# collects it: writing it out at each process's exit takes a little time.
COVERAGE_ENV=()
[ -n "${COVERAGE:-}" ] && COVERAGE_ENV=(-e NODE_V8_COVERAGE=/usr/src/app/.v8-coverage)

WORKSPACE="$(pwd)"
# Field separator for the results. Not a tab: `read` folds runs of whitespace
# separators, so an empty field would vanish.
SEP=$'\x1f'
ROOT="${RUNNER_TEMP:-/tmp}/lanes"
LANE_COUNT=$(jq 'length' <<< "$LANES")

rm -rf "$WORKSPACE/.test-timings"; sudo -n rm -rf "$ROOT" 2> /dev/null || rm -rf "$ROOT"
mkdir -p "$ROOT" "$WORKSPACE/.v8-coverage" "$WORKSPACE/.test-timings"

lane_tree() {
  if [ -e "$ROOT/$1/use-checkout" ]; then echo "$WORKSPACE"; else echo "$ROOT/$1/tree"; fi
}

# A running container's IP on its lane network, or its name if it has none
container_address() {
  local ip
  ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1" 2> /dev/null)
  echo "${ip:-$1}"
}

start_lane() {
  local lane=$1 dir="$ROOT/$1" tree
  tree=$(lane_tree "$lane")
  mkdir -p "$dir/logs" "$dir/meta"
  # An overlay of the checkout: instant, and the lane's writes land in its
  # own upper directory, never in the checkout the other lanes see. Where it
  # can't mount, the first lane uses the checkout itself and the others a copy.
  mkdir -p "$tree" "$dir/upper" "$dir/work"
  if ! sudo -n mount -t overlay overlay \
    -o "lowerdir=$WORKSPACE,upperdir=$dir/upper,workdir=$dir/work" "$tree" 2> /dev/null; then
    if [ "$lane" = 0 ]; then
      touch "$dir/use-checkout"
    else
      cp -a "$WORKSPACE/app" "$WORKSPACE/scripts" "$WORKSPACE/config" "$WORKSPACE/proxy" "$tree/"
    fi
  fi
  docker network create "lane-$lane" > /dev/null
  docker run -d --name "lane-$lane-redis" --network "lane-$lane" "$REDIS_IMAGE" > /dev/null
  # The runner creates the bucket and waits for MinIO (scripts/tests/util/bucket.js).
  # A fixed console port: left to choose one, MinIO now and then picks a port
  # already in use inside its own container and exits at once ("Unable to
  # initialize console server: Specified port is already in use").
  docker run -d --name "lane-$lane-minio" --network "lane-$lane" --user root \
    -e MINIO_ROOT_USER=blot-test -e MINIO_ROOT_PASSWORD=blot-test-secret \
    "$MINIO_IMAGE" server /data --address :9000 --console-address :9001 > /dev/null
  # The test processes reach Redis and MinIO by IP, not by name: every new
  # connection to a name is a lookup through Docker's embedded DNS, and the S3
  # client counts the lookup in its 5 s connection timeout, so a lookup that
  # stalls costs a spec 5 s and a retry. Falls back to the name if a container
  # has no IP (it exited), so the failure still names it.
  container_address "lane-$lane-redis" > "$dir/redis-host"
  container_address "lane-$lane-minio" > "$dir/minio-host"
  for i in $(seq 1 30); do
    docker exec "lane-$lane-redis" redis-cli ping > /dev/null 2>&1 && return 0
    sleep 1
  done
  echo "lane $lane: Redis did not start"
}

run_process() {
  local lane=$1 n=$2 suite=$3 part=$4 dir="$ROOT/$1" tree
  local log="$dir/logs/$n.log" name="lane-$lane-test-$n" start status
  tree=$(lane_tree "$lane")

  # Some suites leave keys behind; the next process needs an empty database
  docker exec "lane-$lane-redis" redis-cli flushall > /dev/null

  # Each process its own folder: V8 names its files by pid and time, which
  # can repeat across containers
  mkdir -p "$dir/coverage/$n"

  start=$(date +%s)
  timeout "$PROCESS_TIMEOUT" docker run --rm --name "$name" \
    --network "lane-$lane" \
    -e BLOT_REDIS_HOST="$(cat "$dir/redis-host")" \
    -e BLOT_STORAGE_BUCKET=blot-test-storage \
    -e BLOT_STORAGE_ENDPOINT="http://$(cat "$dir/minio-host"):9000" \
    -e BLOT_STORAGE_REGION=us-east-1 \
    -e BLOT_AWS_KEY=blot-test \
    -e BLOT_AWS_SECRET=blot-test-secret \
    -e BLOT_STRIPE_KEY -e BLOT_STRIPE_SECRET -e BLOT_STRIPE_PRODUCT \
    -e BLOT_TEST_TIMINGS="/lane/$n.json" \
    "${COVERAGE_ENV[@]}" \
    -v "$tree/app:/usr/src/app/app" \
    -v "$tree/scripts:/usr/src/app/scripts" \
    -v "$tree/config:/usr/src/app/config" \
    -v "$tree/proxy:/usr/src/app/proxy" \
    -v "$dir/coverage/$n:/usr/src/app/.v8-coverage" \
    -v "$dir/meta:/lane" \
    "$IMAGE_TAG" \
    sh -c "node scripts/tests '$suite' --files-from=/lane/$n.files" \
    > "$log" 2>&1
  status=$?
  if [ "$status" = 124 ]; then
    echo "Timed out after $PROCESS_TIMEOUT" >> "$log"
    docker rm -f "$name" > /dev/null 2>&1
  fi

  printf "%s$SEP%s$SEP%s$SEP%s$SEP%s\n" "$n" "$suite" "$part" "$status" "$(( $(date +%s) - start ))" \
    >> "$dir/results"
  echo "lane $((lane + 1)): $suite $part $([ "$status" = 0 ] && echo passed || echo "FAILED ($status)") in $(( $(date +%s) - start ))s"
}

run_lane() {
  local lane=$1 count n
  count=$(jq ".[$lane] | length" <<< "$LANES")
  for n in $(seq 1 "$count"); do
    jq -r ".[$lane][$((n - 1))].files[]" <<< "$LANES" > "$ROOT/$lane/meta/$n.files"
    run_process "$lane" "$n" \
      "$(jq -r ".[$lane][$((n - 1))].suite" <<< "$LANES")" \
      "$(jq -r ".[$lane][$((n - 1))].part" <<< "$LANES")"
  done
}

# How starved this runner was while the lanes ran, printed at the end. Once,
# every lane of a job ran three to eight times slower than on the re-run, with
# the same lanes: processes took seconds to start and the specs ran past their
# timeouts in four unrelated suites. These counters tell such a runner apart
# from a slow spec: the time in which some task waited for the CPU, for I/O or
# for memory (/proc/pressure, in microseconds), and the CPU time the
# hypervisor gave to other machines (steal, in clock ticks, of all ticks).
runner_counters() {
  local r
  for r in cpu io memory; do
    awk '/^some/ { sub("total=", "", $5); print $5; exit }' "/proc/pressure/$r" 2> /dev/null || echo 0
  done
  awk '/^cpu / { t = 0; for (i = 2; i <= NF; i++) t += $i; print $9, t; exit }' /proc/stat
}
read -r -d '' -a counters_start < <(runner_counters)

# Set up every lane before starting any, so the copies and container starts
# don't compete with running specs.
setup_start=$(date +%s)
for lane in $(seq 0 $((LANE_COUNT - 1))); do start_lane "$lane" & done
wait
echo "Lanes set up in $(( $(date +%s) - setup_start ))s"

pids=()
for lane in $(seq 0 $((LANE_COUNT - 1))); do
  run_lane "$lane" &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid"; done

read -r -d '' -a counters_end < <(runner_counters)
lanes_seconds=$(( $(date +%s) - setup_start ))
pressure=$(awk -v s="${counters_start[*]}" -v e="${counters_end[*]}" -v secs="$lanes_seconds" 'BEGIN {
  split(s, a, " "); split(e, b, " ")
  wall = (secs > 0 ? secs : 1) * 1e6
  ticks = b[5] - a[5]
  steal = 0
  if (ticks > 0) steal = 100 * (b[4] - a[4]) / ticks
  printf "some task waited for the CPU %.0f%%, for I/O %.0f%% and for memory %.0f%% of the time; steal %.1f%% of CPU time",
    100 * (b[1] - a[1]) / wall, 100 * (b[2] - a[2]) / wall, 100 * (b[3] - a[3]) / wall, steal
}')
echo "Runner over the ${lanes_seconds}s of the lanes: $pressure"
echo "Runner over the ${lanes_seconds}s of the lanes: $pressure" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

failed=0
{
  echo "| Lane | Suite | Part | Files | Result | Seconds |"
  echo "|---|---|---|---|---|---|"
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

for lane in $(seq 0 $((LANE_COUNT - 1))); do
  dir="$ROOT/$lane"
  if [ -n "${COVERAGE:-}" ]; then
    # The containers run as root and V8 writes its files readable by their
    # owner only
    sudo -n chown -R "$(id -u):$(id -g)" "$dir/coverage" 2> /dev/null || true
    for cov in "$dir"/coverage/*/; do
      [ -d "$cov" ] || continue
      node "$(dirname "$0")/prune-coverage.js" "$cov"
      for f in "$cov"*.json; do
        [ -e "$f" ] && mv "$f" "$WORKSPACE/.v8-coverage/r${RUNNER_INDEX:-0}-l$lane-p$(basename "$cov")-$(basename "$f")"
      done
    done
  fi
  while IFS="$SEP" read -r n suite part status seconds; do
    label="$suite $part"
    files=$(wc -l < "$dir/meta/$n.files" | tr -d ' ')
    if [ "$status" = 0 ]; then
      echo "::group::✓ $label, $files files (${seconds}s)"
      cat "$dir/logs/$n.log"
      echo "::endgroup::"
      result=passed
    else
      failed=1
      result="**failed**"
      echo "::error::$label failed (exit $status)"
      echo "──────── $label failed (exit $status), lane $((lane + 1)) ────────"
      echo "Spec files:"; sed 's/^/  /' "$dir/meta/$n.files"
      cat "$dir/logs/$n.log"
      # If a lane's MinIO never answers (scripts/tests/util/bucket.js), show
      # what became of it. Once it had exited at start over its console port.
      if grep -q "The simulated S3 at" "$dir/logs/$n.log"; then
        echo "MinIO for lane $((lane + 1)):"
        docker inspect "lane-$lane-minio" --format \
          '  {{.State.Status}}, exit code {{.State.ExitCode}}, OOM killed {{.State.OOMKilled}}, error "{{.State.Error}}", started {{.State.StartedAt}}, finished {{.State.FinishedAt}}{{range .NetworkSettings.Networks}}, IP {{.IPAddress}}{{end}}' 2>&1
        docker logs --tail 40 "lane-$lane-minio" 2>&1 | sed 's/^/  /'
      fi
    fi
    echo "| $((lane + 1)) | $suite | $part | $files | $result | $seconds |" \
      >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  done < "$dir/results"
done

# Every process's per-file seconds, merged
jq -s 'add // {}' "$ROOT"/*/meta/*.json > "$WORKSPACE/.test-timings/${GITHUB_JOB:-test}-${RUNNER_INDEX:-0}.json" 2>/dev/null \
  || echo '{}' > "$WORKSPACE/.test-timings/${GITHUB_JOB:-test}-${RUNNER_INDEX:-0}.json"

# Warn when timings.json no longer matches what the specs take (not when
# collecting coverage, which slows the specs down)
[ -z "${COVERAGE:-}" ] && node "$(dirname "$0")/drift.js" \
  "$WORKSPACE/.test-timings/${GITHUB_JOB:-test}-${RUNNER_INDEX:-0}.json" || true

for lane in $(seq 0 $((LANE_COUNT - 1))); do
  docker rm -f "lane-$lane-redis" "lane-$lane-minio" > /dev/null 2>&1
  docker network rm "lane-$lane" > /dev/null 2>&1
  mountpoint -q "$ROOT/$lane/tree" 2> /dev/null && sudo -n umount "$ROOT/$lane/tree"
done

exit $failed
