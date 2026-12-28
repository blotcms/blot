#!/usr/bin/env bash
#
# Shared by blue-green.sh and try-issuance.sh. Source it, do not run it.
# Everything here runs ON the production host, from the copy blot-deploy
# extracts at the commit it deploys (config/host/scripts/blot-deploy.sh):
#
#   /var/lib/blot-deploy/releases/<sha>/proxy/deploy, and live/ for the live one
#
# blue-green.sh deploys a unit: ghcr.io/blotcms/blot:<sha>, OpenResty and Node
# in one container (#2119), which the `unit` stage of config/docker/Dockerfile
# labels im.blot.kind=unit.
#
# Settings come from the environment, with these defaults for production:
#
#   PROXY_ENV_FILE         /etc/blot/proxy.env  docker --env-file for the proxy
#                                               (see proxy.env.example); it comes
#                                               after secrets.env
#   PROXY_UNIT_SETTINGS    unit-settings.env next to this file  the unit's memory,
#                                               paths and sandbox ports, written
#                                               from scripts/deploy/constants.js
#                                               by scripts/deploy/unit-settings.js
#                                               (blot-deploy writes it)
#   PROXY_DISK_CACHE_DIR   /var/instance-ssd/disk-cache  the disk cache every
#                                               proxy container on the host shares
#   PROXY_LOG_DIR          /var/instance-ssd/logs   fail2ban and logrotate
#                                               read the access log here
#   PROXY_APP_LOG_SOCKET   /run/blot-log/app.sock  rsyslog's socket for app.log
#                                               (config/host/rsyslog); without
#                                               it a unit logs to json-file only
#                                               (see log_args)
#   PROXY_CERT_DIR         /etc/ssl/private     wildcard cert + key (read-only)
#   PROXY_GLOBAL_STATIC_DIR /var/www/blot/app/blog/static  the app's own static
#                                               assets, read-only in the units
#                                               (see run_args()); each deploy
#                                               copies the image's over it
#                                               (see sync_static)
#   PROXY_UNIT_CGROUP_DIR  /sys/fs/cgroup/system.slice/system-blot.slice  where
#                                               the host made each unit's slice
#                                               and its jails' cgroups (only
#                                               read with BLOT_SANDBOX=1)
#   PROXY_AUTOSSL_VOLUME   blot-proxy-auto-ssl  dehydrated account state
#   PROXY_PURGE_URLS       (read from the unit's environment)  comma separated
#   PROXY_CANARY_HOST      preview-of-wireframe-on-david.<BLOT_HOST>
#   PROXY_UNIT_REGISTRY_URL ghcr.io/blotcms/blot  for a bare tag / commit SHA
#   PROXY_HEALTH_TIMEOUT   60 (a deploy: 180)   seconds to wait for a new container
#   PROXY_DRAIN_TIMEOUT    30                   seconds an old container may drain
#   PROXY_DEPLOY_LOCK      /tmp/blot-proxy-deploy.lock  held by every deploy script
#   PROXY_SKIP_CERT_SWEEP  (unset)              1 skips the custom-domain certificate
#                                               checks (see cert_baseline and
#                                               certs_all_served)
#   PROXY_DEPLOY_PAUSE_FILE /etc/blot/deploy-paused  while it exists blue-green.sh
#                                               refuses to run. config/host/cycle.sh
#                                               creates it on both hosts
#   PROXY_DEPLOY_IGNORE_PAUSE (unset)           1 deploys anyway: cycle.sh's own deploys
#   PROXY_DEPLOY_FORCE     (unset)              1 replaces units that already run this
#                                               image, to re-run what happens at boot
#                                               or pick up edited env files (cycle.sh)
#   PROXY_VERIFY_SKIP_REDIS_WRITE (unset)       1 leaves out verify-container's Redis
#                                               write, which a read-only replica refuses.
#                                               Only cycle.sh's app phase sets it
#   PROXY_NOFILE           65536                --ulimit nofile=N:N. Each proxied
#                                               connection holds ~2 fds (client +
#                                               upstream), so worker_connections
#                                               10000 (proxy/config/initial.conf)
#                                               needs ~20000 plus cache/log fds;
#                                               this leaves headroom above that
#
# PROXY_DEPLOY_SLEEP replaces `sleep` (the tests set it to a no-op).

ENV_FILE="${PROXY_ENV_FILE:-/etc/blot/proxy.env}"
DISK_CACHE_DIR="${PROXY_DISK_CACHE_DIR:-/var/instance-ssd/disk-cache}"
LOG_DIR="${PROXY_LOG_DIR:-/var/instance-ssd/logs}"
APP_LOG_SOCKET="${PROXY_APP_LOG_SOCKET:-/run/blot-log/app.sock}"
CERT_DIR="${PROXY_CERT_DIR:-/etc/ssl/private}"
GLOBAL_STATIC_DIR="${PROXY_GLOBAL_STATIC_DIR:-/var/www/blot/app/blog/static}"
UNIT_CGROUP_DIR="${PROXY_UNIT_CGROUP_DIR:-/sys/fs/cgroup/system.slice/system-blot.slice}"
AUTOSSL_VOLUME="${PROXY_AUTOSSL_VOLUME:-blot-proxy-auto-ssl}"
HEALTH_TIMEOUT="${PROXY_HEALTH_TIMEOUT:-60}"
DRAIN_TIMEOUT="${PROXY_DRAIN_TIMEOUT:-30}"
HEALTH_SOCK="/run/openresty/health.sock"
LOCK_FILE="${PROXY_DEPLOY_LOCK:-/tmp/blot-proxy-deploy.lock}"
PAUSE_FILE="${PROXY_DEPLOY_PAUSE_FILE:-/etc/blot/deploy-paused}"
SITE_IP="127.0.0.1"
PRODUCTION_ACME_CA="https://acme-v02.api.letsencrypt.org/directory"
# worker_connections is 10000 (proxy/config/initial.conf) and each
# proxied connection holds about two fds (client + upstream), so 10000
# connections can need about 20000; add cache/log/socket fds on top and
# Docker's default (1024) is nowhere close. This is the CONTAINER's limit; the
# config also raises worker_rlimit_nofile itself (to 20480, initial.conf) for
# the same reason. 65536 leaves real headroom above both - a root dockerd
# allows it.
NOFILE="${PROXY_NOFILE:-65536}"

# Memory limit for the short-lived helper containers (validate_image,
# image_logs_to_file, reset_cache_dir). On a host shared with Redis and the
# units nothing else bounds them. They run `openresty -t`, a grep, mv and
# rm -rf, each well under 100MB; the page cache a big rm touches is
# reclaimable, so it does not count against this.
TRANSIENT_MEMORY="${PROXY_TRANSIENT_MEMORY:-256m}"

RELEASE_ID="${RELEASE_ID:-unknown}"
# The unit live_checks asks whether the purge endpoint is reachable from: the
# one being checked
PURGE_CONTAINER="${PURGE_CONTAINER:-}"

COMMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SETTINGS="${PROXY_UNIT_SETTINGS:-$COMMON_DIR/unit-settings.env}"
# Where each unit's Node processes serve (<unit>-a.sock, <unit>-b.sock), on the
# host and in the container; the settings file says the same.
SOCKET_DIRECTORY=/run/blot

# Never fail because the terminal went away: a deploy ignores SIGPIPE and
# must still be able to finish and roll back with nobody watching.
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" 2>/dev/null || true; }
die() { log "ERROR: $*" >&2; exit 1; }
nap() { ${PROXY_DEPLOY_SLEEP:-sleep} "$1"; }

# Commands which need root (systemctl). blot-deploy runs these scripts as root;
# run by hand as another user `sudo -n` fails rather than prompting. Its only
# caller is blue-green.sh's fresh-start check for a bare-metal openresty unit,
# which then passes without having checked.
sys() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi
}

# One deploy at a time on this host: two scripts would stop and rename each other's units
# and remove each other's containers. Held (fd 9) until the script exits.
# Deploys run as root (blot-deploy), other scripts that take the lock as
# ec2-user (config/host/deploy.sh's rsyslog step, older deploys), and
# fs.protected_regular refuses a creating open of another user's file in /tmp,
# so an existing lock is opened read-only (flock does not need write access).
acquire_lock() {
  if [ -e "$LOCK_FILE" ]; then
    exec 9<"$LOCK_FILE" || die "cannot open the deploy lock $LOCK_FILE"
  else
    exec 9>>"$LOCK_FILE" || die "cannot open the deploy lock $LOCK_FILE"
    chmod 666 "$LOCK_FILE" 2>/dev/null || true
  fi
  flock -n 9 || die "another proxy deploy is already running on this host (lock $LOCK_FILE)"
}

# Exact names only: `docker ps --filter name=blot-blue` is a substring regex
# that also matches blot-blue-previous, so these list the names and grep -x them.
running() { docker ps --format '{{.Names}}' | grep -qx "$1"; }
exists() { docker ps -a --format '{{.Names}}' | grep -qx "$1"; }

# The two units that are always running: blot-blue and blot-green. A unit being
# replaced is kept, stopped, as blot-<unit>-previous.
UNITS="blue green"
unit_name() { echo "blot-$1"; }
other_unit() { if [ "$1" = blue ]; then echo green; else echo blue; fi; }
# blue or green, from any unit container name (blot-blue, blot-blue-previous)
unit_of() { local n="${1#blot-}"; echo "${n%%-*}"; }

env_value() { # env_value <file> <NAME> - last assignment, quotes and `export` stripped
  grep -E "^(export )?$2=" "$1" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "'\""
}

load_env() {
  [ -r "$ENV_FILE" ] || die "cannot read $ENV_FILE (see proxy/deploy/proxy.env.example)"
  BLOT_HOST="$(env_value "$ENV_FILE" BLOT_HOST)"
  [ -n "$BLOT_HOST" ] || die "BLOT_HOST is not set in $ENV_FILE"
  # An empty value in an --env-file overrides the image's default, which
  # would render an empty Redis host into the certificate adapter.
  REDIS_HOST="$(env_value "$ENV_FILE" PROXY_REDIS_HOST)"
  [ -n "$REDIS_HOST" ] || die "PROXY_REDIS_HOST is not set in $ENV_FILE"
  # Same for the purge listener: an empty address renders `listen :8077`, which
  # binds the unauthenticated /purge and /inspect on every interface.
  [ -n "$(env_value "$ENV_FILE" PROXY_PRIVATE_IP)" ] || die "PROXY_PRIVATE_IP is not set in $ENV_FILE"
  CANARY_HOST="${PROXY_CANARY_HOST:-preview-of-wireframe-on-david.$BLOT_HOST}"
  # Any other PROXY_* setting left empty overrides the image's default with
  # nothing too (an empty CA, resolver or upstream renders an unusable config).
  local empty
  empty="$(grep -E "^(export )?PROXY_[A-Z_]+=[\"']*$" "$ENV_FILE" | cut -d= -f1 | tr '\n' ' ' || true)"
  [ -z "$empty" ] || die "$ENV_FILE sets $empty to nothing, which overrides the image's default with an empty value: give it a value or remove the line"
  # Without a shared hook secret each instance generates its own, which is
  # fine for one proxy but fails an ACME hook call that lands on the other of
  # two. Not fatal: a deploy before the variable is set has to work.
  [ -n "$(env_value "$ENV_FILE" PROXY_ACME_HOOK_SECRET)" ] || log "WARNING: PROXY_ACME_HOOK_SECRET is not set in $ENV_FILE: each proxy generates its own ACME hook secret, so two running at once can fail certificate issuance (see proxy.env.example)"
  # A staging (or test) ACME directory left in the env file would have every
  # new custom domain issued a certificate no browser trusts.
  local ca
  ca="$(env_value "$ENV_FILE" PROXY_ACME_CA || true)"
  if [ -n "$ca" ] && [ "$ca" != "$PRODUCTION_ACME_CA" ] && [ "${PROXY_ALLOW_ACME_CA:-}" != 1 ]; then
    die "PROXY_ACME_CA in $ENV_FILE is $ca, not Let's Encrypt production: remove it (it is for try-issuance.sh, which sets it itself), or set PROXY_ALLOW_ACME_CA=1"
  fi
}

# Keys that /etc/blot/secrets.env and proxy.env both set, to different values,
# one per line. A unit gets both files (secrets.env first), and when a key is in
# both the later file wins for the whole container, Node included, so a stale
# copy of BLOT_HOST or BLOT_PURGE_TOKEN in proxy.env would silently change what
# Node sees. The same value in both is fine.
env_conflicts() { # env_conflicts <first file> <second file>
  awk '
    /^[[:space:]]*(#|$)/ { next }
    { i = index($0, "="); if (!i) next; k = substr($0, 1, i - 1); v = substr($0, i + 1) }
    FILENAME == ARGV[1] { a[k] = v; next }
    (k in a) && a[k] != v { print k }
  ' "$1" "$2" | sort -u
}

# A unit's slice (config/host/scripts/unit-cgroups): its container runs in it
# beside its two sandbox jails, and its MemoryMax is the whole unit's memory
# (#2795). The host makes it, so a slice whose limit differs from UNIT_MEMORY
# means the host and scripts/deploy/constants.js disagree.
unit_slice() { echo "$UNIT_CGROUP_DIR/system-blot-$1.slice"; }
require_unit_slice() { # require_unit_slice <unit>
  local slice want have d
  slice="$(unit_slice "$1")"
  for d in "$slice" "$slice/sandbox" "$slice/browser"; do
    [ -d "$d" ] \
      || die "BLOT_SANDBOX=1 is set in $ENV_FILE but $d does not exist: run npm run deploy-host (config/host/deploy.sh), which installs the units' slices and blot-unit-cgroups.service (Amazon Linux 2023, cgroup v2)"
  done
  want="$(memory_bytes "$UNIT_MEMORY")"
  have="$(cat "$slice/memory.max" 2>/dev/null || true)"
  [ "$have" = "$want" ] \
    || die "$slice/memory.max is ${have:-unreadable}, but UNIT_MEMORY is $UNIT_MEMORY ($want bytes): make MemoryMax in config/host/scripts/unit-cgroups/system-blot-$1.slice and UNIT.memory in scripts/deploy/constants.js agree, then run npm run deploy-host"
}

# docker's size (512m, 3584m, 2g) in bytes
memory_bytes() { # memory_bytes <size>
  local n="${1%[kKmMgG]}"
  case "$1" in
    *[kK]) echo $((n * 1024)) ;;
    *[mM]) echo $((n * 1024 * 1024)) ;;
    *[gG]) echo $((n * 1024 * 1024 * 1024)) ;;
    *) echo "$1" ;;
  esac
}

# The settings file (the numbers in scripts/deploy/constants.js), the two env
# files, and the host directories the container mounts. Before anything is
# stopped.
load_unit_settings() {
  [ -r "$UNIT_SETTINGS" ] \
    || die "cannot read $UNIT_SETTINGS: deploy a unit with blot-deploy, which writes it from scripts/deploy/constants.js (or: node scripts/deploy/unit-settings.js > proxy/deploy/unit-settings.env)"
  # shellcheck disable=SC1090
  . "$UNIT_SETTINGS"
  SECRETS_ENV_FILE="${PROXY_SECRETS_ENV_FILE:-$SECRETS_ENV_FILE}"
  [ -r "$SECRETS_ENV_FILE" ] || die "cannot read $SECRETS_ENV_FILE, which a unit gets as well as $ENV_FILE"
  local conflicts
  conflicts="$(env_conflicts "$SECRETS_ENV_FILE" "$ENV_FILE" | tr '\n' ' ')"
  [ -z "$conflicts" ] || die "$SECRETS_ENV_FILE and $ENV_FILE set different values for: $conflicts- a unit gets both and the later file ($ENV_FILE) would win for Node too: make them agree or remove the key from one"
  local d
  for d in "$DATA_DIRECTORY_ON_SERVER" "$TMP_DIRECTORY" "$SOCKET_DIRECTORY"; do
    [ -d "$d" ] || die "$d does not exist on this host (a unit mounts it)"
  done
  if [ "$(env_value "$ENV_FILE" BLOT_SANDBOX)" = 1 ]; then
    for d in $UNITS; do
      require_unit_slice "$d"
    done
  fi
  # the longer of the two defaults: Node has to start as well
  HEALTH_TIMEOUT="${PROXY_HEALTH_TIMEOUT:-180}"
  # and a unit drains OpenResty and then node-a, so it is given its stop
  # timeout (also its --stop-timeout) to stop
  DRAIN_TIMEOUT="${PROXY_DRAIN_TIMEOUT:-$UNIT_STOP_TIMEOUT}"
}

# A bare tag or commit SHA means the image CI publishes
# (.github/workflows/unit-image.yml); anything with a / or : is used as given.
UNIT_REGISTRY_URL="${PROXY_UNIT_REGISTRY_URL:-ghcr.io/blotcms/blot}"
resolve_image() {
  case "$1" in */*|*:*) echo "$1" ;; *) echo "$UNIT_REGISTRY_URL:$1" ;; esac
}

# Is this image a unit? The `unit` stage of config/docker/Dockerfile labels its image
# im.blot.kind=unit, and blue-green.sh refuses any other: an image without Node
# would replace units that carry it. The image has to be on the host.
image_is_unit() { # image_is_unit <image>
  [ "$(docker image inspect -f '{{index .Config.Labels "im.blot.kind"}}' "$1" 2>/dev/null)" = unit ]
}

# The commit a unit image was built from, which is its tag: the app's
# BLOT_RELEASE_ID. blot-deploy deploys <repository>:<sha>@sha256:<digest>, the
# tag for this and the digest for Docker, which ignores the tag then.
release_id() { # release_id <image>
  local ref="${1%@sha256:*}"
  case "$ref" in *@*) echo unknown ;; */*:*) echo "${ref##*:}" ;; */*) echo unknown ;; *:*) echo "${ref##*:}" ;; *) echo unknown ;; esac
}

# After a committed deploy, remove the other tags of the deployed image's
# repository, so proxy deploys do not pile up ~400MB images between app deploys
# (scripts/deploy prunes every unused image, but only when it runs). Only this
# repository, never the image just deployed; `docker rmi` refuses an image any
# container still uses. Best effort: it never fails the deploy.
prune_old_images() { # prune_old_images <image just deployed>
  local image="${1%@sha256:*}" ref repo
  case "$image" in *@*) return 0 ;; esac
  repo="${image%:*}"
  docker images "$repo" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | while read -r ref; do
    if [ "$ref" = "$image" ] || [ "$ref" = "$repo:<none>" ]; then continue; fi
    if docker rmi "$ref" >/dev/null 2>&1; then log "Removed old image $ref"; fi
  done
  return 0
}

# What a container was created from, and what an image is, as ids: a tag that was
# pulled again names a different image than the container runs.
container_image_id() { docker inspect -f '{{.Image}}' "$1" 2>/dev/null; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }

ensure_image() { # pull only when it is not already on the host
  docker image inspect "$1" >/dev/null 2>&1 || { log "Pulling $1"; docker pull "$1"; }
}

# Empty a cache directory without waiting for millions of files to be deleted:
# move every top-level entry (a cache has few: its shard directories) into
# .trash/<timestamp>/, which is instant on one filesystem, then delete that in
# a detached container so the deploy carries on. The files belong to uid 1000
# (the nginx worker), so both containers run as root, from <image> only because
# it is already on the host and has sh and rm.
reset_cache_dir() { # reset_cache_dir <host dir> <image>
  local dir="$1" image="$2" trash
  trash=".trash/$(date -u +%Y%m%dT%H%M%SZ)-$$"
  log "Emptying $dir (moving its contents to $dir/$trash, deleted in the background)"
  docker run --rm --user 0 --entrypoint sh -v "$dir":/cache --memory "$TRANSIENT_MEMORY" "$image" -c '
    set -e; cd /cache; mkdir -p "$1"
    for e in .[!.]* ..?* *; do
      # .proxy-temp stays: a running OpenResty writes responses there, and does
      # not recreate it (reverse-proxy-fill.conf).
      { [ -e "$e" ] || [ -L "$e" ]; } && [ "$e" != .trash ] && [ "$e" != .proxy-temp ] && mv "$e" "$1/"
    done
    exit 0' sh "$trash" >/dev/null || return 1
  # all of .trash, so what an interrupted earlier reset left goes too
  docker run -d --rm --user 0 --entrypoint sh -v "$dir":/cache --memory "$TRANSIENT_MEMORY" "$image" -c 'rm -rf /cache/.trash' >/dev/null || true
}

# Copy the image's own static files (the copy Node reads, at
# /usr/src/app/app/blog/static) over the host directory the units mount
# read-only and OpenResty serves for cdn. from disk, so a new host and every
# deploy have what the image has. It only adds and overwrites, never deletes:
# pages a CDN cached for a year still point at older file names. An image
# without that directory (the e2e's stand-ins) is left alone.
sync_static() { # sync_static <image>
  local image="$1" out
  log "Copying the static files of $image into $GLOBAL_STATIC_DIR"
  out=$(docker run --rm --user 0 --entrypoint sh --memory "$TRANSIENT_MEMORY" -v "$GLOBAL_STATIC_DIR":/out "$image" -c '
    d=/usr/src/app/app/blog/static
    if [ -d "$d" ]; then cp -a "$d"/. /out/ && echo copied; else echo "no $d in the image"; fi') || return 1
  log "$out"
}

# Arguments for a unit container, from the settings file. Host networking, so
# OpenResty shares :80/:443 with the other unit (reuseport), and for the Node side:
#   - no published port: node-a serves on its socket alone (config/index.js),
#     so two units never both want 8080
#   - the host's Redis, DNS and purge listener (BLOT_REVERSE_PROXY_URLS, on
#     the host's loopback) are reached directly
#   - the container shares the host's loopback, so nothing else may bind the
#     ports above
#   - with BLOT_SANDBOX=1 in proxy.env, the flags the nsjail sandbox needs
#     (app/sandbox): the host's cgroup namespace, a seccomp profile that is
#     Docker's default plus a few syscalls, the unit's slice (--cgroup-parent)
#     and its jails' cgroups in it, which the host made
#     (config/host/scripts/unit-cgroups), and /dev/net/tun for pasta.
#     Screenshots run in its browser jail, and the app's fetches of untrusted
#     URLs run as sandbox jobs (fetch, fetch-image) with their own network jail.
#     Without it there is neither, and production refuses those features
#     (helper/screenshot and its egress check) rather than fetching directly; load_unit_settings has already refused if a subtree is
#     missing.
# The env files: secrets.env (what Node gets), then proxy.env,
# then the -e settings below, each overriding the one before; load_unit_settings
# refuses a key the two files set differently.
run_args() { # run_args <name>
  local name="$1" unit
  log_args "$name"
  unit="$(unit_of "$name")"
  # Node writes a diagnostic report here if it dies of a fatal error such as V8
  # running out of heap (the data directory outlives the container)
  local node_options="--max-old-space-size=$UNIT_NODE_A_MAX_OLD_SPACE_SIZE --report-on-fatalerror --report-directory=$DATA_DIRECTORY_ON_CONTAINER/$NODE_REPORT_DIRECTORY/$name --report-exclude-env --report-exclude-network"
  RUN_ARGS=(
    --name "$name"
    --network host
    --cap-add SYS_NICE
    --ulimit "nofile=$NOFILE:$NOFILE"
    # must stay above the app's drain timeout (app/helper/drain.js)
    --stop-timeout "$UNIT_STOP_TIMEOUT"
    "${LOG_ARGS[@]}"
    # Every process a docker exec starts inherits this score, so a script in
    # a unit is the first thing the kernel kills under memory pressure.
    # SYS_RESOURCE is what lets the supervisor, which runs as root, lower the
    # score of tini and of the processes that must outlive a script (see
    # "Kill order" in proxy/unit/supervisor.sh); it drops the capability from
    # everything it starts.
    --oom-score-adj 1000
    --cap-add SYS_RESOURCE
    --memory "$UNIT_MEMORY" --cpus "$UNIT_CPUS" --cpu-shares "$UNIT_CPU_SHARES"
    --env-file "$SECRETS_ENV_FILE"
    --env-file "$ENV_FILE"
    -e "BLOT_UNIT=$unit"
    -e "PROXY_UNIT=$unit"
    -e PROXY_UPSTREAM_MODE=unit
    -e "CONTAINER_NAME=$name"
    -e "BLOT_RELEASE_ID=$RELEASE_ID"
    # node-a serves on its socket (docker exec'd scripts need the variable
    # too, not just the supervisor), node-b is the worker child it forks
    -e "BLOT_SOCKET=$SOCKET_DIRECTORY/$unit-a.sock"
    -e "BLOT_WORKER_SOCKET=$SOCKET_DIRECTORY/$unit-b.sock"
    # the supervisor gives these to node-a alone; NODE_OPTIONS, which a script
    # run with docker exec inherits, is the small default heap
    -e "BLOT_NODE_A_OPTIONS=$node_options"
    -e "NODE_OPTIONS=--max-old-space-size=$UNIT_SCRIPT_MAX_OLD_SPACE_SIZE"
    -e "BLOT_WORKER_MAX_OLD_SPACE_SIZE=$UNIT_NODE_B_MAX_OLD_SPACE_SIZE"
    -e "BLOT_TMP_DIRECTORY=$TMP_DIRECTORY"
    # rslave: a mount made on the host at this path reaches the running unit
    --mount "type=bind,source=$DATA_DIRECTORY_ON_SERVER,target=$DATA_DIRECTORY_ON_CONTAINER,bind-propagation=rslave"
    # scratch space on the instance store; --mount fails on a missing source
    --mount "type=bind,source=$TMP_DIRECTORY,target=$TMP_DIRECTORY"
    # both units' sockets, so each proxy can reach the other's Node as its backup
    --mount "type=bind,source=$SOCKET_DIRECTORY,target=$SOCKET_DIRECTORY"
    -v "$DISK_CACHE_DIR":/var/cache/openresty
    -v "$LOG_DIR":/var/log/openresty
    -v "$AUTOSSL_VOLUME":/etc/resty-auto-ssl
    -v "$CERT_DIR":/etc/ssl/private:ro
    -v "$GLOBAL_STATIC_DIR":/var/www/blot/app/blog/static:ro
  )
  if [ "$(env_value "$ENV_FILE" BLOT_SANDBOX)" = 1 ]; then
    require_unit_slice "$unit"
    local slice
    slice="$(unit_slice "$unit")"
    RUN_ARGS+=(
      # The unit's slice holds this container and its jails under one memory
      # limit (#2795): see require_unit_slice
      --cgroup-parent "system-blot-$unit.slice"
      # nsjail puts each job in a cgroup of its own, which --cgroupns=private
      # can't reach; the bind below is the host-made subtree for this unit
      --cgroupns=host
      --security-opt "seccomp=$COMMON_DIR/sandbox-seccomp.json"
      --mount "type=bind,source=$slice/sandbox,target=/sandbox-cgroup"
      -e BLOT_SANDBOX_SOCKET=/run/blot-sandbox/broker.sock
      --device /dev/net/tun
      --mount "type=bind,source=$slice/browser,target=/sandbox-browser-cgroup"
    )
  fi
}

# The unit's output goes to rsyslog, which appends it to app.log in $LOG_DIR
# (config/host/rsyslog/blot-app-log.conf), tagged <name>/<commit>: unlike the
# json-file logs it outlives the container. Docker keeps its own copy too
# (dual logging, the cache-* options, as large as the json-file logs were), so
# `docker logs` still works. Non-blocking: if rsyslog falls behind, Docker
# drops lines past its buffer rather than block the app's stdout. Docker
# refuses to start a container whose syslog socket is missing, so a host
# without it (before config/host/deploy.sh has run) keeps json-file.
log_args() { # log_args <name>
  if [ -S "$APP_LOG_SOCKET" ]; then
    LOG_ARGS=(
      --log-driver syslog
      --log-opt "syslog-address=unixgram://$APP_LOG_SOCKET"
      --log-opt "tag=$1/${RELEASE_ID:0:7}"
      --log-opt mode=non-blocking --log-opt max-buffer-size=16m
      --log-opt "cache-max-size=$LOG_MAX_SIZE" --log-opt "cache-max-file=$LOG_MAX_FILE" --log-opt "cache-compress=$LOG_COMPRESS"
    )
  else
    log "No $APP_LOG_SOCKET: $1 logs to json-file only, not app.log (run config/host/deploy.sh)"
    LOG_ARGS=(--log-driver json-file --log-opt "max-size=$LOG_MAX_SIZE" --log-opt "max-file=$LOG_MAX_FILE" --log-opt "compress=$LOG_COMPRESS")
  fi
}

# Render the image's config with this host's settings and have nginx parse it.
# Only the certificate directory is mounted: the check must not touch the live
# cache or logs. `openresty -t` can bind the listeners, and this check runs on
# the default bridge, where a PROXY_PRIVATE_IP that is not loopback is not a
# local address (prod: "bind() ... failed (99: Address not available)"), so
# allow non-local binds in the container's own network namespace.
validate_image() { # validate_image <image>
  docker run --rm --entrypoint bash --memory "$TRANSIENT_MEMORY" \
    --sysctl net.ipv4.ip_nonlocal_bind=1 \
    --env-file "$ENV_FILE" -e PROXY_FETCH_CDN_IPS=false -e PROXY_UPSTREAM_MODE=unit \
    -v "$CERT_DIR":/etc/ssl/private:ro \
    "$1" -c 'render-config >/dev/null && /usr/local/openresty/bin/openresty -t' 2>&1
}

# The access log must land in $LOG_DIR: fail2ban and logrotate read it there,
# and the container has no ban layer of its own. Images are built for stdout
# logging by default (LOG_TO_STDOUT=true); a production image needs
# LOG_TO_STDOUT=false.
image_logs_to_file() { # image_logs_to_file <image>
  docker run --rm --entrypoint bash --memory "$TRANSIENT_MEMORY" --env-file "$ENV_FILE" \
    -e PROXY_FETCH_CDN_IPS=false "$1" \
    -c 'render-config >/dev/null && grep -Eq "^[[:space:]]*access_log /var/log/openresty/access.log" /usr/local/openresty/nginx/conf/nginx.conf'
}

# The container answers on a per-container Unix socket, so the other unit
# (they share :80/:443 with reuseport) cannot answer for it.
proxy_answers() { # proxy_answers <name>
  docker exec "$1" curl -fsS -o /dev/null --unix-socket "$HEALTH_SOCK" http://localhost/health >/dev/null 2>&1
}

# A unit is healthy only when its proxy, node-a and node-b all answer /health
# on their sockets (the image's own HEALTHCHECK leaves node-b out, because
# node-a restarts it; a deploy wants it up).
healthy() { # healthy <name>
  proxy_answers "$1" || return 1
  local unit; unit="$(unit_of "$1")"
  docker exec "$1" curl -fsS -o /dev/null --unix-socket "$SOCKET_DIRECTORY/$unit-a.sock" http://localhost/health >/dev/null 2>&1 \
    && docker exec "$1" curl -fsS -o /dev/null --unix-socket "$SOCKET_DIRECTORY/$unit-b.sock" http://localhost/health >/dev/null 2>&1
}

wait_healthy() { # wait_healthy <name> <timeout> [check function, default healthy]
  local deadline=$(( $(date +%s) + $2 ))
  while ! "${3:-healthy}" "$1"; do
    running "$1" || return 1
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    nap 1
  done
}

# The deploy-time checks of the app itself, run inside the unit
# (scripts/deploy/verify-container): Redis, the data directory, the storage bucket,
# the sandbox, a canary blog and the dashboard log-in page rendered by this
# container's own node-a. Blue runs them before green is touched. As the app
# user, uid 1000 (the image ends USER root, for OpenResty's master): run as
# root the writable checks would pass on root-owned directories.
verify_unit() { # verify_unit <name>
  local out skip=""
  log "Verifying $1 (scripts/deploy/verify-container)"
  [ "${PROXY_VERIFY_SKIP_REDIS_WRITE:-}" != 1 ] || skip=--skip-redis-write
  # $skip unquoted: empty, it must not become an empty argument
  # shellcheck disable=SC2086
  if ! out="$(timeout 90 docker exec --user 1000:1000 -e HOME=/home/node "$1" node /usr/src/app/scripts/deploy/verify-container/index.js "$RELEASE_ID" $skip 2>&1)"; then
    printf '%s\n' "$out" >&2
    return 1
  fi
  printf '%s\n' "$out"
}

# ---- what the outside world sees -------------------------------------------

# HTTP status of a request to this host for <host> on <port> (default 443),
# with the certificate verified against the system CAs, so a placeholder or
# expired certificate fails here.
https_status() { # https_status <host> [path] [port]
  local port="${3:-443}"
  # --connect-to keeps the Host header and SNI as <host> (no :port) whatever
  # port the proxy under test is on
  curl -sS -o /dev/null -w '%{http_code}' --max-time 10 \
    --connect-to "$1:443:$SITE_IP:$port" "https://$1${2:-/}" 2>/dev/null || echo 000
}

# The hosts whose answers are compared before and after a change: the site,
# the canary blog and, if PROXY_CUSTOM_DOMAIN is set, a custom domain (whose
# certificate comes from Redis, not the wildcard file).
check_hosts() {
  echo "$BLOT_HOST"
  echo "$CANARY_HOST"
  if [ -n "${PROXY_CUSTOM_DOMAIN:-}" ]; then echo "$PROXY_CUSTOM_DOMAIN"; fi
}

snapshot() { # snapshot [port] -> "host=status host=status ..."
  local h out=""
  for h in $(check_hosts); do out+="$h=$(https_status "$h" / "${1:-443}") "; done
  echo "${out% }"
}

# ---- custom-domain certificates ---------------------------------------------
# lua-resty-auto-ssl keeps one certificate per custom domain in Redis
# (ssl:<domain>:latest). The wildcard file is checked above, but these are the
# certificates customers see, and the ones a broken container would get wrong
# without any of the checked hosts noticing. So ask the proxy for every one of
# them (by SNI) and require the same certificates from the replacement.

# redis-cli against PROXY_REDIS_HOST: a host name or address, or unix:<path>
# for Redis's Unix socket, whose path redis-cli wants without the prefix.
redis_cli() {
  case "$REDIS_HOST" in
    unix:*) redis-cli -s "${REDIS_HOST#unix:}" "$@" ;;
    *) redis-cli -h "$REDIS_HOST" "$@" ;;
  esac
}

# SCAN by hand: `redis-cli --scan --count` needs redis-cli 7, and the
# production host has 6.2, whose --scan uses SCAN's default COUNT of 10 (a
# round trip per 10 keys of the whole keyspace).
# Fails (rather than listing nothing) if a SCAN fails or returns an error
# reply, so a broken Redis cannot pass for one with no custom domains. The loop
# is not piped: a failure inside a pipeline would be lost.
custom_cert_domains() {
  local cursor=0 reply keys=""
  while :; do
    reply=$(redis_cli --raw scan "$cursor" match 'ssl:*:latest' count 1000) || return 1
    cursor=$(printf '%s\n' "$reply" | head -n 1)
    case "$cursor" in ''|*[!0-9]*) return 1 ;; esac
    keys="$keys$(printf '%s\n' "$reply" | tail -n +2)
"
    [ "$cursor" != 0 ] || break
  done
  printf '%s' "$keys" | sed '/^$/d' | sed -E 's/^ssl:(.*):latest$/\1/' | sort -u
}

# The proxy treats a stored certificate whose expiry has passed as missing
# (get_cert in proxy/config/init.conf), so a domain that presents none (or, on
# a swap, a different one, once the replacement issues a new certificate)
# because its stored certificate had expired is not the replacement's fault.
# expired_cert_domains lists such domains, from domain names on stdin. It is
# called BEFORE the replacement starts (or, on a fresh start, before the
# sweep), because the replacement's own handshakes can replace the stored
# certificate. The expiry is read from the stored JSON with awk, as no JSON
# tool is guaranteed on the host. One redis-cli session reads every key, one
# reply line per key.
expired_cert_domains() {
  local domains
  domains="$(sed '/^$/d')"
  [ -n "$domains" ] || return 0
  paste -d' ' <(printf '%s\n' "$domains") \
    <(printf '%s\n' "$domains" | sed 's/^/get ssl:/; s/$/:latest/' | redis_cli --raw 2>/dev/null \
      | awk '{ if (match($0, /"expiry":[0-9]+/)) print substr($0, RSTART + 9, RLENGTH - 9); else print "-" }') \
    | awk -v now="$(date +%s)" '$2 != "-" && $2 + 0 <= now { print $1 }'
}

# drop_expired: lines starting with a domain name on stdin, minus the domains
# in $EXPIRED_CERTS (newline separated)
drop_expired() {
  awk -v list="${EXPIRED_CERTS:-}" 'BEGIN { n = split(list, a, "\n"); for (i = 1; i <= n; i++) if (a[i] != "") e[a[i]] = 1 } !($1 in e)'
}

# cert_probe <port> -> "<domain> <sha256 fingerprint | none>" lines (unsorted)
# for the domains on stdin, 16 handshakes at a time, 5 s each
cert_probe() {
  local port="$1"
  sed '/^$/d' | xargs -r -P 16 -I{} bash -c '
    fp=$(echo | timeout 5 openssl s_client -connect "$1:$2" -servername "$3" 2>/dev/null \
      | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)
    echo "$3 ${fp:-none}"' _ "$SITE_IP" "$port" {}
}

# cert_sweep [port] -> sorted "<domain> <sha256 fingerprint | none>" lines.
# A domain that came back with none is probed once more after a pause: when
# the whole proxy stalls for a few seconds (a stretch of 69 domains in a row
# timed out together on 20 Nov 2026), every handshake in that stretch fails
# at once, and the stall is over by the second look. A domain with no
# certificate stays none and costs one more timeout.
cert_sweep() {
  local port="${1:-443}" domains first none again
  domains="$(custom_cert_domains)" || return 1
  first="$(printf '%s\n' "$domains" | cert_probe "$port")"
  none="$(printf '%s\n' "$first" | awk '$2 == "none" { print $1 }')"
  if [ -n "$none" ]; then
    sleep 5
    again="$(printf '%s\n' "$none" | cert_probe "$port")"
    first="$( { printf '%s\n' "$first" | awk '$2 != "none"'; printf '%s\n' "$again"; } )"
  fi
  printf '%s\n' "$first" | sed '/^$/d' | sort
}

# stored_cert_fps: domains on stdin -> "<domain> <fingerprint>" lines for the
# ones with a certificate in ssl:<domain>:latest (the first in fullchain_pem,
# the one the proxy serves). One pipelined redis-cli call reads them all; the
# fingerprints are computed here. Read with awk and sed, as no JSON tool is
# guaranteed on the host; the JSON string is unescaped as lua-cjson writes it
# (newlines as \n, every / as \/).
stored_cert_fps() {
  local domains d pem fp
  domains="$(sed '/^$/d')"
  [ -n "$domains" ] || return 0
  while IFS= read -r d <&3 && IFS= read -r pem <&4; do
    [ "$pem" != - ] || continue
    fp=$(printf '%s\n' "$pem" | sed -e 's/\\\//\//g' -e 's/\\r//g' -e 's/\\n/\n/g' -e 's/\\\\/\\/g' | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)
    [ -z "$fp" ] || echo "$d $fp"
  done 3< <(printf '%s\n' "$domains") 4< <(printf '%s\n' "$domains" | sed 's/^/get ssl:/; s/$/:latest/' | redis_cli --raw 2>/dev/null \
    | awk '{ if (match($0, /"fullchain_pem":"[^"]*"/)) print substr($0, RSTART + 17, RLENGTH - 18); else print "-" }')
}

# Every domain that presented a certificate before must present the same one
# now, or the one Redis holds for it now. (A domain with none before is not
# held against the replacement.) A renewal is written to Redis at once, but a
# unit keeps serving the old certificate from auto-ssl's in-memory cache for up
# to an hour, so for that hour the two units differ for that domain and the
# unit now answering may be either. Serving what Redis holds is correct; a
# different certificate, or none, fails. A renewal pass changes a few percent
# of the domains at once; if more than a quarter changed (and more than 10),
# that is a broken replacement, and nothing is looked up.
certs_unchanged() { # certs_unchanged <baseline> <now>
  local bad total count stored
  bad=$(comm -23 <(printf '%s\n' "$1" | grep -v ' none$' | sort) <(printf '%s\n' "$2" | sort) | drop_expired)
  if [ -n "$bad" ]; then
    total=$(printf '%s\n' "$1" | grep -vc ' none$')
    count=$(printf '%s\n' "$bad" | wc -l | tr -d ' ')
    if [ "$count" -le 10 ] || [ $((count * 4)) -le "$total" ]; then
      stored="$(printf '%s\n' "$bad" | awk '{ print $1 }' | stored_cert_fps)"
      bad=$(printf '%s\n' "$bad" | while read -r domain fp; do
        now=$(printf '%s\n' "$2" | awk -v d="$domain" '$1 == d { print $2 }')
        # From a here-string, not a pipe: grep -q stops at the first match,
        # and with pipefail a writer cut off by that would fail the check
        if [ -n "$now" ] && [ "$now" != none ] && grep -qxF "$domain $now" <<< "$stored"; then
          log "  $domain was renewed and serves the certificate Redis holds" >&2
        else
          echo "$domain $fp"
        fi
      done)
    fi
  fi
  [ -z "$bad" ] || {
    log "custom-domain certificates changed or went missing ($(printf '%s\n' "$bad" | wc -l | tr -d ' ')): first few, as they were:"
    printf '%s\n' "$bad" | head -5 | while read -r line; do log "  $line"; done
    return 1
  }
}

# Record the certificates the running proxy serves; CERT_BASELINE is what
# live_checks compares against. Refuses to go on with no
# certificates to compare unless PROXY_SKIP_CERT_SWEEP=1.
cert_baseline() {
  CERT_BASELINE=""
  [ "${PROXY_SKIP_CERT_SWEEP:-}" != 1 ] || { log "PROXY_SKIP_CERT_SWEEP=1: not comparing custom-domain certificates"; return 0; }
  command -v redis-cli >/dev/null 2>&1 \
    || { log "redis-cli is not installed, so custom-domain certificates cannot be compared (PROXY_SKIP_CERT_SWEEP=1 to skip)"; return 1; }
  CERT_BASELINE="$(cert_sweep | sed '/^$/d')"
  EXPIRED_CERTS="$(printf '%s\n' "$CERT_BASELINE" | awk '{ print $1 }' | expired_cert_domains)"
  local total served
  total=$(printf '%s\n' "$CERT_BASELINE" | sed '/^$/d' | wc -l | tr -d ' ')
  served=$(printf '%s\n' "$CERT_BASELINE" | sed '/^$/d' | grep -vc ' none$' || true)
  [ "$served" -gt 0 ] \
    || { log "no custom-domain certificate could be read from the running proxy ($total in Redis): nothing to compare (PROXY_SKIP_CERT_SWEEP=1 to skip)"; return 1; }
  log "Custom-domain certificates: $served of $total in Redis are being served"
}

# A fresh start has no running proxy to compare with, so require instead that
# the new one presents a certificate for EVERY custom domain in Redis
# (ssl:<domain>:latest), looked up by SNI. A container that cannot read or
# serve them would otherwise pass every other check. A Redis with no custom
# domains has nothing to serve and passes.
certs_all_served() { # certs_all_served [port]
  [ "${PROXY_SKIP_CERT_SWEEP:-}" != 1 ] || { log "PROXY_SKIP_CERT_SWEEP=1: not checking custom-domain certificates"; return 0; }
  command -v redis-cli >/dev/null 2>&1 \
    || { log "redis-cli is not installed, so custom-domain certificates cannot be checked (PROXY_SKIP_CERT_SWEEP=1 to skip)"; return 1; }
  local sweep total missing wildcard redis_wildcard
  EXPIRED_CERTS="$(custom_cert_domains | expired_cert_domains)"
  sweep="$(cert_sweep "${1:-443}")" \
    || { log "cannot list the custom domains in Redis (SCAN failed), so their certificates cannot be checked"; return 1; }
  sweep="$(printf '%s\n' "$sweep" | sed '/^$/d')"
  total=$(printf '%s\n' "$sweep" | sed '/^$/d' | wc -l | tr -d ' ')
  # A custom domain served the wildcard file is auto-ssl falling back: it
  # could not load that domain's certificate, and browsers will reject it.
  wildcard=$(openssl x509 -in "$CERT_DIR/letsencrypt-domain.pem" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)
  # Custom domains fall back to the disk file today, but neither wildcard
  # (disk, or the current one in Redis) is ever a custom domain's certificate.
  redis_wildcard=$(redis_wildcard_fingerprint)
  missing="$(printf '%s\n' "$sweep" | awk -v w="$wildcard" -v r="$redis_wildcard" '$2 == "none" || (w != "" && $2 == w) || (r != "" && $2 == r) { print $1 }' | drop_expired)"
  if [ -n "$missing" ]; then
    log "no certificate of its own presented for $(printf '%s\n' "$missing" | wc -l | tr -d ' ') of $total custom domains in Redis: first few:"
    printf '%s\n' "$missing" | head -5 | while read -r line; do log "  $line"; done
    return 1
  fi
  log "Custom-domain certificates: all $total in Redis are being served"
}

all_ok() { ! echo "$1" | tr ' ' '\n' | grep -v '=200$' | grep -q .; }

# SHA-256 fingerprint of the wildcard certificate in Redis, empty if there is
# none or it cannot be read.
redis_wildcard_fingerprint() {
  local pem
  pem=$(redis_cli --raw get blot:openresty:ssl:pem 2>/dev/null || true)
  [ -n "$pem" ] || return 0
  echo "$pem" | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true
}

# The certificate being served must be the wildcard certificate the app keeps
# in Redis (renewed there by app/scheduler/renew-wildcard-ssl.js), not the
# image's self-signed placeholder or a stale one. The file on disk is only the
# fallback when Redis has none, and goes stale once the app renews.
served_cert_matches_wildcard() { # served_cert_matches_wildcard [port]
  local served expected
  served=$(echo | openssl s_client -connect "$SITE_IP:${1:-443}" -servername "$BLOT_HOST" 2>/dev/null \
    | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)
  expected=$(redis_wildcard_fingerprint)
  [ -n "$expected" ] || expected=$(openssl x509 -in "$CERT_DIR/letsencrypt-domain.pem" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)
  [ -n "$served" ] && [ "$served" = "$expected" ]
}

purge_urls() {
  # From the running container, not the secrets file: the file may have been
  # edited since the container was created, and the app uses what it started with.
  local urls="${PROXY_PURGE_URLS:-$(docker exec "$PURGE_CONTAINER" printenv BLOT_REVERSE_PROXY_URLS 2>/dev/null || true)}"
  echo "$urls" | tr ',' '\n' | sed '/^$/d'
}

# Blot purges the proxy cache from inside its Node process, at the purge
# listener (:8077, PROXY_PRIVATE_IP on the host's loopback in production). The probe sends the unit's own
# BLOT_PURGE_TOKEN (as the app does) to the listener's root: an
# authorised request gets the listener's 404, an unreachable address or a
# rejected token (403, a token mismatch between Node and the proxy) fails.
purge_reachable() {
  local url urls
  urls="$(purge_urls)"
  [ -n "$urls" ] || { log "$PURGE_CONTAINER has no BLOT_REVERSE_PROXY_URLS (recreate it after editing secrets.env, or set PROXY_PURGE_URLS)"; return 1; }
  while read -r url; do
    docker exec "$PURGE_CONTAINER" node -e '
      const u = new URL(process.argv[1]);
      require(u.protocol === "https:" ? "https" : "http")
        .get(u, { timeout: 5000, headers: process.env.BLOT_PURGE_TOKEN
          ? { "X-Blot-Purge-Token": process.env.BLOT_PURGE_TOKEN } : {} },
          (r) => { r.resume(); process.exit(r.statusCode === 404 || r.statusCode === 200 ? 0 : 1); })
        .on("timeout", function () { this.destroy(); process.exit(1); })
        .on("error", () => process.exit(1));
    ' "$url" || { log "purge endpoint $url is not reachable from $PURGE_CONTAINER, or rejects its BLOT_PURGE_TOKEN"; return 1; }
  done <<< "$urls"
}

# Redis holds the custom-domain certificates and allowlist; none of the hosts
# checked above needs it, so probe it directly (host networking: the container
# sees what the host sees). A socket has to answer PING: the file a dead Redis
# leaves behind still exists, but nothing is listening on it.
redis_reachable() {
  case "$REDIS_HOST" in
    unix:*)
      command -v redis-cli >/dev/null 2>&1 \
        || { log "redis-cli is not installed, so the Redis socket ${REDIS_HOST#unix:} cannot be checked"; return 1; }
      [ "$(timeout 5 redis-cli -s "${REDIS_HOST#unix:}" ping 2>/dev/null || true)" = PONG ] \
        || { log "Redis does not answer on its socket ${REDIS_HOST#unix:} (is it running, and is the path right?)"; return 1; }
      ;;
    *)
      timeout 5 bash -c "</dev/tcp/$REDIS_HOST/6379" 2>/dev/null \
        || { log "the proxy cannot reach Redis at $REDIS_HOST:6379"; return 1; }
      ;;
  esac
}

# No checked host exercises every Node process, so probe the node-a and node-b
# sockets of each running unit directly.
upstreams_reachable() {
  local u addr
  for u in $UNITS; do
    running "$(unit_name "$u")" || continue
    for addr in "$SOCKET_DIRECTORY/$u-a.sock" "$SOCKET_DIRECTORY/$u-b.sock"; do
      [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --unix-socket "$addr" http://localhost/health || true)" = 200 ] \
        || { log "$u's Node socket $addr is not healthy"; return 1; }
    done
  done
}

# Every checked host answers as it did before ($1, from snapshot; empty = no
# baseline, so every host must answer 200), the certificate served is the one
# on disk, every custom-domain certificate is the one served before
# (CERT_BASELINE, when set), Node can still reach the purge endpoint, and
# Redis and every running unit's Node sockets are reachable.
live_checks() { # live_checks <expected-snapshot | ""> [port]
  local got
  got=$(snapshot "${2:-443}")
  if [ -n "$1" ]; then
    [ "$got" = "$1" ] || { log "answers changed: expected [$1] got [$got]"; return 1; }
  else
    all_ok "$got" || { log "not every host answers 200: [$got]"; return 1; }
  fi
  served_cert_matches_wildcard "${2:-443}" \
    || { log "the certificate served is not the wildcard certificate in Redis (or $CERT_DIR/letsencrypt-domain.pem if Redis has none)"; return 1; }
  if [ -n "${CERT_BASELINE:-}" ]; then certs_unchanged "$CERT_BASELINE" "$(cert_sweep "${2:-443}")" || return 1; fi
  purge_reachable || return 1
  redis_reachable || return 1
  upstreams_reachable || return 1
}
