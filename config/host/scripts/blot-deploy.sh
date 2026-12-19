#!/bin/bash
#
# blot-deploy: deploys the units, blot-blue and blot-green, on this host.
# Installed as /usr/local/bin/blot-deploy by config/host/deploy.sh. Runs as root.
#
#   deploy [<sha>]          the maintainer, in ec2-user's shell (a function in
#   deploy status           config/host/.bashrc for sudo blot-deploy)
#   deploy log
#   deploy rollback
#   ssh blot-deploy deploy [<sha>]   an agent, with the restricted deploy key:
#   ssh blot-deploy status           the key's forced command is
#   ssh blot-deploy log              sudo -n blot-deploy --agent
#
# Commands:
#   deploy [<sha>] [--skip-checks]
#       Fetches master into the host's own clone of the public repository and
#       deploys <sha> (default: master's head), which must be on master. Shows
#       the live and target commits, the commits between them and any changed
#       paths that need a closer look (FLAGGED below), asks to confirm, then
#       runs the deploy detached from the ssh session and follows its output.
#       The deploy waits for CI (REQUIRED and OPTIONAL below: up to 40 minutes
#       for master's head, 2 for another commit), for the image, resolves the
#       image's digest and deploys that, so the tag cannot move in between.
#       --skip-checks (the maintainer only, emergencies only) skips the CI wait.
#   rollback
#       Deploys the release that was live before the live one (from the deploy
#       log), with the same checks except CI. The maintainer only.
#   status   follows the running deploy's output, or shows the last one's end
#   log      the last deploys, one line each
#
# Agent mode (--agent) is non-interactive and reads the command from
# SSH_ORIGINAL_COMMAND, parsed strictly (no shell): only `deploy`,
# `deploy <sha>`, `status` and `log`. It refuses a deploy whose commits since
# the live release touch a FLAGGED path, an older commit than the live one, or a
# live release it cannot find: those need the maintainer. This is a policy
# guard for well-behaved agents, not a security boundary: whoever holds the
# ec2-user key can run blot-deploy without --agent.
#
# config/host/cycle.sh deploys to a host that is not live yet through
# scripts/deploy/units.sh, which runs:
#   blot-deploy deploy <sha> --host-cycle [--digest sha256:<hex>] [--ignore-pause]
#     [--force] [--skip-redis-write] [--allow-acme-ca]
# --host-cycle skips CI (the image already runs on the old host), the demo
# folders and the deployed email, runs in the foreground and does not ask.
# --digest pulls exactly the image the old host runs.
#
# What it runs comes from the clone, at the target commit: proxy/deploy
# (blue-green.sh and common.sh) and scripts/deploy (unit-settings.js,
# demo-folders.js), never from a checkout elsewhere or the image. The Node
# scripts use only Node's built-ins and run with the host's node (nodejs22,
# installed by deploy.sh and host/setup.sh); the deployed email runs in a unit.
#
# One deploy at a time (flock on $LOCK). Every deploy appends a line to
# $HISTORY: time, mode, key fingerprint, source address, commit, digest, result.
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# The tests point these elsewhere. sudo resets the environment, so neither the
# deploy user nor ec2-user's `deploy` can set them.
REPO_URL="${BLOT_DEPLOY_REPO_URL:-https://github.com/blotcms/blot.git}"
API="${BLOT_DEPLOY_API:-https://api.github.com/repos/blotcms/blot}"
REGISTRY="${BLOT_DEPLOY_REGISTRY:-ghcr.io/blotcms/blot}"
STATE="${BLOT_DEPLOY_STATE:-/var/lib/blot-deploy}"
HISTORY="${BLOT_DEPLOY_HISTORY:-/var/log/blot-deploy.log}"
RUNS="${BLOT_DEPLOY_RUNS:-/var/log/blot-deploy}"
LOCK="${BLOT_DEPLOY_LOCK:-/run/blot-deploy.lock}"
# A read-only GitHub token, optional: without it the API allows 60 requests an
# hour from this address, so CI is polled every 75 seconds.
TOKEN_FILE="${BLOT_DEPLOY_TOKEN_FILE:-/etc/blot/github-read-token}"
POLL="${BLOT_DEPLOY_POLL:-}"
IMAGE_POLL="${BLOT_DEPLOY_IMAGE_POLL:-15}"
SELF="${BLOT_DEPLOY_SELF:-/usr/local/bin/blot-deploy}"
# Seconds to wait for CI: master's head, another commit (the tests shorten them)
CI_LIMIT="${BLOT_DEPLOY_CI_LIMIT:-2400}"
CI_LIMIT_CUSTOM="${BLOT_DEPLOY_CI_LIMIT_CUSTOM:-120}"
# Seconds the detached run waits for the lock the front end hands over
LOCK_WAIT="${BLOT_DEPLOY_LOCK_WAIT:-30}"
# Where the deploy user kept the demo folders' marker when GitHub deployed
OLD_DEMO_MARKER="${BLOT_DEPLOY_OLD_DEMO_MARKER:-/home/deploy/demo-folders.json}"
MIRROR="$STATE/repo.git"
TAILING=""

REQUIRED="node app-e2e unit-image"
OPTIONAL="integration .github/workflows/proxy-deploy-e2e.yml"
# Paths whose change since the live release the maintainer looks at before a
# deploy: an agent's deploy refuses them.
# The demo folders' settings and pin, because demo-folders.js reads them on
# the host as root; .gitattributes, because it changes what git archive writes.
FLAGGED='^(\.github/|config/docker/|package\.json$|package-lock\.json$|scripts/deploy/|proxy/deploy/|config/host/|app/templates/demo/|app/templates/folders$)|(^|/)\.gitattributes$'

say() { printf '%s\n' "$*"; }
die() { printf 'blot-deploy: %s\n' "$*" >&2; exit 1; }
refuse() { printf 'blot-deploy: %s\n' "$*" >&2; exit 2; }
git_m() { git --git-dir="$MIRROR" "$@"; }
short() { printf '%s' "${1:0:7}"; }
subject() { git_m log -1 --format='%s (%cr)' "$1" 2> /dev/null || echo "?"; }
is_sha() { [[ $1 =~ ^[0-9a-fA-F]{7,40}$ ]]; }
node_bin() { command -v node-22 || command -v node || true; }

usage() {
  sed -n '3,/^set -euo/p' "$0" | sed -e '/^set -euo/d' -e 's/^# \{0,1\}//'
}

# ---- who is asking ---------------------------------------------------------

# Sets ARGS from SSH_ORIGINAL_COMMAND. Nothing else is accepted, and nothing in
# it is ever evaluated: the pattern leaves only words of letters and hex.
parse_agent_command() {
  local c="$1"
  if [[ $c =~ ^deploy( [0-9a-fA-F]{7,40})?$ ]] || [ "$c" = status ] || [ "$c" = log ]; then
    read -r -a ARGS <<< "$c"
    return 0
  fi
  case " $c " in *" --skip-checks "*) refuse "--skip-checks needs the maintainer: run deploy on the host" ;; esac
  case "$c" in rollback | "rollback "*) refuse "rollback needs the maintainer: run deploy on the host" ;; esac
  refuse "not allowed: $(printf %q "${c:0:200}"). This key may run only: deploy, deploy <sha>, status, log"
}

# KEY: the ssh key's fingerprint (sshd's ExposeAuthInfo, see deploy.sh), FROM:
# the client's address. Plain words only: they go into the log and an email.
identify() {
  FROM="-" KEY="-"
  local from="${SSH_CLIENT:-}" key=""
  from="${from%% *}"
  [[ $from =~ ^[0-9A-Fa-f:.]{2,45}$ ]] && FROM="$from"
  if [ -n "${SSH_USER_AUTH:-}" ] && [ -f "$SSH_USER_AUTH" ]; then
    key=$(awk '$1 == "publickey" { print $2, $3; exit }' "$SSH_USER_AUTH" 2> /dev/null |
      ssh-keygen -lf - 2> /dev/null | awk '{ print $2 }') || key=""
    [[ $key =~ ^SHA256:[A-Za-z0-9+/=]{20,64}$ ]] && KEY="$key"
  fi
  return 0
}

# ---- the clone ---------------------------------------------------------------

# A blobless clone of master: commits and trees, and the blobs of the files a
# deploy extracts, fetched when first read. No credentials: the repository is
# public, and git objects are content-addressed.
fetch_mirror() {
  install -d -m 700 "$STATE"
  if [ ! -d "$MIRROR" ]; then
    say "Cloning $REPO_URL into $MIRROR (once)"
    git clone --quiet --bare --filter=blob:none --no-tags --single-branch --branch master "$REPO_URL" "$MIRROR.new"
    mv "$MIRROR.new" "$MIRROR"
  fi
  git_m fetch --quiet --no-tags --update-head-ok origin +refs/heads/master:refs/heads/master ||
    die "could not fetch master from $REPO_URL"
}

# resolve <sha prefix>: the full commit, if it is one in the clone
resolve() {
  is_sha "$1" || return 1
  git_m rev-parse --verify --quiet "$(tr 'A-F' 'a-f' <<< "$1")^{commit}"
}

# The commit the running units were deployed from: their BLOT_RELEASE_ID, as
# scripts/prod/read.sh release reads it. Blue's, or green's while blue is down.
live_release() {
  local u id
  for u in blot-blue blot-green; do
    id=$(docker inspect "$u" --format '{{range .Config.Env}}{{println .}}{{end}}' 2> /dev/null |
      sed -n 's/^BLOT_RELEASE_ID=//p' | head -1) || id=""
    if [[ $id =~ ^[0-9a-f]{40}$ ]]; then
      echo "$id"
      return 0
    fi
  done
  return 0
}

# The release live before <live>: the newest successful deploy in the log of
# another commit
# $STATE/previous, written by each deploy that changes the release, outlives
# the history's rotation; the history is the fallback.
previous_release() {
  local kept
  kept=$(cat "$STATE/previous" 2> /dev/null || true)
  if [[ $kept =~ ^[0-9a-f]{40}$ ]] && [ "$kept" != "$1" ]; then
    echo "$kept"
    return 0
  fi
  [ -r "$HISTORY" ] || return 0
  grep ' result=ok' "$HISTORY" | sed -n 's/.* sha=\([0-9a-f]\{40\}\) .*/\1/p' |
    awk -v live="$1" '$0 != live' | tail -1 || true
}

# ---- what changed ----------------------------------------------------------

# show_plan <live or empty> <target>: prints the comparison, sets FLAGS (the
# flagged paths, one per line) and BEHIND (1 when target is older than live)
show_plan() {
  local live="$1" target="$2" count
  FLAGS="" BEHIND=""
  say ""
  if [ -n "$live" ] && git_m cat-file -e "$live^{commit}" 2> /dev/null; then
    say "Live:    $(short "$live")  $(subject "$live")"
  else
    say "Live:    ${live:-unknown}  (not found in the clone: cannot compare)"
  fi
  say "Target:  $(short "$target")  $(subject "$target")"
  say ""
  if [ -z "$live" ] || ! git_m cat-file -e "$live^{commit}" 2> /dev/null; then
    return 0
  fi
  if [ "$live" = "$target" ]; then
    say "The target is the live release: units that run it and are healthy are left alone."
    return 0
  fi
  if git_m merge-base --is-ancestor "$target" "$live"; then
    BEHIND=1
    count=$(git_m rev-list --count "$target..$live")
    say "The target is $count commit(s) BEHIND the live release. These would be undone:"
    git_m log --no-decorate --format='  - %h %s' --max-count=50 "$target..$live"
  else
    count=$(git_m rev-list --count "$live..$target")
    say "$count commit(s) since the live release:"
    git_m log --no-decorate --format='  + %h %s' --max-count=50 "$live..$target"
  fi
  [ "$count" -le 50 ] || say "  ... and $((count - 50)) more"
  # --no-renames: finding renames would fetch every changed blob into the clone
  FLAGS=$(git_m diff --no-renames --name-only "$live" "$target" | grep -E "$FLAGGED" || true)
  if [ -n "$FLAGS" ]; then
    say ""
    say "!!! FLAGGED: these commits change deploy, build or host files. Read them before deploying:"
    sed 's/^/!!!   /' <<< "$FLAGS" | head -40
    [ "$(wc -l <<< "$FLAGS")" -le 40 ] || say "!!!   ... and $(($(wc -l <<< "$FLAGS") - 40)) more"
  fi
  say ""
}

# ---- CI --------------------------------------------------------------------

# The latest attempt of each workflow's push run for <sha>, as
# name<TAB>status<TAB>conclusion<TAB>url, from GitHub's public API, or the one
# line "!unavailable" when the API does not answer (an error, a rate limit).
# Only decides when to go; nothing else is taken from it.
ci_runs() {
  local node config=""
  node=$(node_bin)
  [ -n "$node" ] || die "no node on this host (dnf install nodejs22)"
  [ ! -s "$TOKEN_FILE" ] || config="header = \"Authorization: Bearer $(tr -dc 'A-Za-z0-9_' < "$TOKEN_FILE")\""
  local json
  json=$(printf '%s\n' "$config" |
    curl -fsS --max-time 20 -K - -H 'Accept: application/vnd.github+json' \
      "$API/actions/runs?head_sha=$1&event=push&per_page=100" 2> /dev/null) || {
    echo "!unavailable"
    return 0
  }
  printf '%s' "$json" | "$node" -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        const best = {};
        for (const r of JSON.parse(s).workflow_runs || []) {
          const b = best[r.name];
          if (!b || r.run_attempt > b.run_attempt) best[r.name] = r;
        }
        for (const r of Object.values(best)) {
          const clean = (v) => String(v || "").replace(/[\t\n\r]/g, " ");
          console.log([r.name, r.status, r.conclusion, r.html_url].map(clean).join("\t"));
        }
      });' 2> /dev/null || echo "!unavailable"
}

# ci_state <sha>: "ok", "pending <names>", "unavailable" (GitHub's API did not
# answer) or "fail <name> <conclusion> <url>",
# as deploy.yml decided: the REQUIRED workflows must have run and passed, the
# OPTIONAL ones (path-filtered) must have passed if they ran.
ci_state() {
  local runs name row status conclusion url pending=""
  runs=$(ci_runs "$1")
  if [ "$runs" = "!unavailable" ]; then
    echo unavailable
    return 0
  fi
  for name in $REQUIRED $OPTIONAL; do
    row=$(awk -F'\t' -v n="$name" '$1 == n' <<< "$runs")
    if [ -z "$row" ]; then
      case " $OPTIONAL " in *" $name "*) ;; *) pending="$pending $name" ;; esac
      continue
    fi
    IFS=$'\t' read -r _ status conclusion url <<< "$row"
    if [ "$status" != completed ]; then
      pending="$pending $name"
    elif [ "$conclusion" != success ]; then
      echo "fail $name $conclusion $url"
      return 0
    fi
  done
  if [ -z "$pending" ]; then echo ok; else echo "pending$pending"; fi
}

# wait_for_ci <sha> <seconds>
wait_for_ci() {
  local sha="$1" limit="$2" start now state poll="$POLL"
  [ -n "$poll" ] || if [ -s "$TOKEN_FILE" ]; then poll=20; else poll=75; fi
  start=$(date +%s)
  say "Waiting for CI on $(short "$sha") (up to $((limit / 60)) min, checking every ${poll}s)"
  while :; do
    state=$(ci_state "$sha")
    case "$state" in
      ok)
        say "[ok] CI passed for $(short "$sha")"
        return 0
        ;;
      fail\ *)
        read -r _ name conclusion url <<< "$state"
        say "[FAIL] CI workflow '$name' concluded '$conclusion' for $(short "$sha"): $url"
        say "   Fix it and deploy again, or (the maintainer, emergencies only) deploy --skip-checks."
        return 1
        ;;
    esac
    now=$(date +%s)
    if [ $((now - start)) -ge "$limit" ] && [ "$state" = unavailable ]; then
      say "[FAIL] GitHub's API did not answer (rate limited?), so CI on $(short "$sha") could not be checked in time."
      say "   Deploy again later, or (the maintainer, emergencies only) deploy --skip-checks."
      return 1
    elif [ $((now - start)) -ge "$limit" ]; then
      say "[FAIL] CI did not finish for $(short "$sha") in time (still waiting for:${state#pending})."
      return 1
    fi
    if [ "$state" = unavailable ]; then
      say "  GitHub API unavailable (rate limited?): trying again ($(((now - start) / 60)) of $((limit / 60)) min)"
    else
      say "  waiting for CI:${state#pending} ($(((now - start) / 60)) of $((limit / 60)) min)"
    fi
    sleep "$poll"
  done
}

# ---- the image -------------------------------------------------------------

# image_digest <sha> <seconds>: waits for $REGISTRY:<sha>, pulls it and prints
# the digest it was pulled at (sha256:...)
image_digest() {
  local sha="$1" limit="$2" start digest
  start=$(date +%s)
  until docker manifest inspect "$REGISTRY:$sha" > /dev/null 2>&1; do
    [ $(($(date +%s) - start)) -lt "$limit" ] || {
      say "[FAIL] no image $REGISTRY:$sha after ${limit}s. unit-image.yml publishes one for the tip commit of each master push only." >&2
      return 1
    }
    say "  waiting for the image $REGISTRY:$sha" >&2
    sleep "$IMAGE_POLL"
  done
  docker pull --quiet "$REGISTRY:$sha" > /dev/null || return 1
  digest=$(docker image inspect "$REGISTRY:$sha" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
    sed -n "s|^$REGISTRY@\(sha256:[0-9a-f]\{64\}\)\$|\1|p" | head -1)
  [ -n "$digest" ] || {
    say "[FAIL] cannot find the digest of $REGISTRY:$sha" >&2
    return 1
  }
  echo "$digest"
}

# ---- the deploy itself -----------------------------------------------------

# Runs detached (systemd-run) once the maintainer said yes or an agent asked,
# or in the foreground for a host cycle. Everything it needs is in the
# environment systemd-run was given (start_run).
cmd_run() {
  local sha="$RUN_SHA" id="$RUN_ID" log="$RUNS/$RUN_ID.log" dir digest="-" image node wait=1500 live_dir before
  RESULT=failed DIGEST="-"
  if [ "${RUN_DETACHED:-}" = 1 ]; then
    exec >> "$log" 2>&1
    echo $$ > "$RUNS/$id.pid"
    # The front end let go of the lock just before starting this
    exec 8>> "$LOCK"
    if ! flock -w "$LOCK_WAIT" 8; then
      say "=== blot-deploy $id: another deploy took the lock first: NOT deployed"
      printf '%s mode=%s key=%s from=%s sha=%s digest=- result=lost-lock\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RUN_MODE" "$RUN_KEY" "$RUN_FROM" "$sha" >> "$HISTORY"
      echo lost-lock > "$RUNS/$id.result"
      exit 1
    fi
  fi
  trap record EXIT
  say "=== blot-deploy $id: $(short "$sha") ($RUN_MODE, key $RUN_KEY, from $RUN_FROM)"
  [ "$RUN_CUSTOM" = 1 ] && wait=120

  if [ "$RUN_SKIP_CI" = 1 ]; then
    say "Not waiting for CI ($RUN_SKIP_REASON)"
  else
    wait_for_ci "$sha" "$([ "$RUN_CUSTOM" = 1 ] && echo "$CI_LIMIT_CUSTOM" || echo "$CI_LIMIT")" || return 1
  fi

  if [ -n "${RUN_DIGEST:-}" ]; then
    # A host cycle: exactly what the old host runs, by digest alone
    say "Pulling $REGISTRY:$sha@$RUN_DIGEST, the old host's image"
    docker pull --quiet "$REGISTRY:$sha@$RUN_DIGEST" > /dev/null || die "cannot pull $REGISTRY@$RUN_DIGEST"
    # A pull by digest leaves no tag, and the deploy scripts, reset-cache.sh
    # and read.sh look the image up by <repository>:<sha>
    docker tag "$REGISTRY@$RUN_DIGEST" "$REGISTRY:$sha" || die "cannot tag $REGISTRY@$RUN_DIGEST as $REGISTRY:$sha"
    digest="$RUN_DIGEST"
  else
    digest=$(image_digest "$sha" "$wait") || return 1
  fi
  DIGEST="$digest"
  image="$REGISTRY:$sha@$digest"
  say "Image: $image"

  # The deploy scripts at the target commit, from the clone
  dir="$STATE/releases/$sha"
  rm -rf "$dir"
  install -d -m 700 "$dir"
  git_m archive --format=tar "$sha" proxy/deploy scripts/deploy | tar -x -C "$dir" ||
    die "cannot extract proxy/deploy and scripts/deploy at $sha"
  node=$(node_bin)
  [ -n "$node" ] || die "no node on this host (dnf install nodejs22)"
  "$node" "$dir/scripts/deploy/unit-settings.js" > "$dir/proxy/deploy/unit-settings.env" ||
    die "scripts/deploy/unit-settings.js failed"
  # Keep the last five, and the live one ($STATE/live, below)
  live_dir=$(readlink -f "$STATE/live" 2> /dev/null || true)
  find "$STATE/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | tail -n +6 |
    cut -d' ' -f2- | while read -r old; do [ "$old" = "$live_dir" ] || rm -rf "$old"; done

  # A blue-green.sh from before deploys by digest reads the commit from the
  # image's tag, so give it the tag
  grep -q '@sha256' "$dir/proxy/deploy/common.sh" || {
    say "This commit's proxy/deploy predates deploys by digest: deploying the tag"
    image="$REGISTRY:$sha"
  }

  # The demo blogs' folders aren't in the image (#2940): sync the ones that
  # changed in the running unit before it is replaced. Never fails the deploy,
  # which may be the fix for it; a failed folder is retried next time.
  # The marker the deploy user kept when GitHub deployed, so the first deploy
  # from here doesn't sync every folder again
  if [ ! -e "$STATE/demo-folders.json" ] && [ -f "$OLD_DEMO_MARKER" ]; then
    install -m 600 "$OLD_DEMO_MARKER" "$STATE/demo-folders.json"
    say "Took over the demo folders' marker from $OLD_DEMO_MARKER"
  fi
  if [ "$RUN_HOST_CYCLE" = 1 ]; then
    :
  elif [ ! -f "$dir/scripts/deploy/demo-folders.js" ]; then
    say "No scripts/deploy/demo-folders.js at $(short "$sha"): skipping the demo folders"
  else
    say "Syncing the demo folders"
    BLOT_DEMO_FOLDERS_GIT_DIR="$MIRROR" \
      BLOT_DEMO_FOLDERS_MARKER="$STATE/demo-folders.json" BLOT_DEMO_FOLDERS_CLONE="$STATE/demo-folders" \
      timeout 3600 "$node" "$dir/scripts/deploy/demo-folders.js" "$sha" < /dev/null ||
      say "WARNING: the demo folders did not all sync; the next deploy retries them"
  fi

  before=$(live_release)
  say "Running blue-green.sh $image"
  env ${RUN_IGNORE_PAUSE:+PROXY_DEPLOY_IGNORE_PAUSE=1} ${RUN_FORCE:+PROXY_DEPLOY_FORCE=1} \
    ${RUN_SKIP_REDIS_WRITE:+PROXY_VERIFY_SKIP_REDIS_WRITE=1} ${RUN_ALLOW_ACME_CA:+PROXY_ALLOW_ACME_CA=1} \
    bash "$dir/proxy/deploy/blue-green.sh" "$image" < /dev/null || return 1
  RESULT=ok
  # The scripts of what runs now, for what needs them between deploys:
  # cycle.sh's reset-cache.sh, try-issuance.sh
  ln -sfn "releases/$sha" "$STATE/live"
  if [[ $before =~ ^[0-9a-f]{40}$ ]] && [ "$before" != "$sha" ]; then
    echo "$before" > "$STATE/previous"
  fi

  # One email for the deploy, now both units run it. Not for a host cycle's
  # host, which isn't live. A failure doesn't fail the deploy, which happened.
  if [ "$RUN_HOST_CYCLE" != 1 ]; then
    timeout 60 docker exec --user 1000:1000 -e HOME=/home/node blot-blue node /usr/src/app/scripts/deploy/deployed-email.js \
      "$sha" "$(git_m log -1 --format=%s "$sha" | base64 | tr -d '\n')" "$RUN_MODE" "$RUN_KEY" "$RUN_FROM" < /dev/null ||
      say "Could not send the deployed email"
  fi
}

# The EXIT trap of cmd_run: one line in the log for every deploy
record() {
  local status=$?
  [ "$RESULT" = ok ] || status=1
  printf '%s mode=%s key=%s from=%s sha=%s digest=%s result=%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RUN_MODE" "$RUN_KEY" "$RUN_FROM" "$RUN_SHA" "$DIGEST" "$RESULT" >> "$HISTORY"
  echo "$RESULT" > "$RUNS/$RUN_ID.result"
  if [ "$RESULT" = ok ]; then
    say "=== blot-deploy $RUN_ID: deployed $(short "$RUN_SHA")"
  else
    say "=== blot-deploy $RUN_ID: FAILED"
  fi
  exit "$status"
}

# ---- starting and following ------------------------------------------------

take_lock() {
  install -d -m 700 "$RUNS"
  exec 8>> "$LOCK"
  if ! flock -n 8; then
    say "A deploy is already running:" >&2
    [ ! -r "$RUNS/current" ] || sed 's/^/  /' "$RUNS/current" >&2
    say "Follow it with: deploy status (an agent: ssh blot-deploy status)" >&2
    exit 3
  fi
  prune_runs
}

# Keeps the last 50 runs' .log, .pid and .result
prune_runs() {
  local old
  find "$RUNS" -maxdepth 1 -name '*.log' -printf '%T@ %f\n' | sort -rn | tail -n +51 | cut -d' ' -f2- |
    while read -r old; do rm -f "$RUNS/$old" "$RUNS/${old%.log}.pid" "$RUNS/${old%.log}.result"; done
}

# start_run <sha> <skip CI: 0|1> <reason> <custom: 0|1>: hands the deploy to
# systemd, so a dropped ssh connection doesn't stop it, then follows it
start_run() {
  local id base n=1
  base="$(date -u +%Y%m%dT%H%M%SZ)-$(short "$1")" id="$base"
  # Two runs in one second (a refusal, then a retry) keep their own files
  while [ -e "$RUNS/$id.log" ] || [ -e "$RUNS/$id.result" ]; do id="$base-$((n += 1))"; done
  printf 'run %s\ncommit %s\nmode %s\nstarted %s\n' "$id" "$1" "$MODE" "$(date -u +%FT%TZ)" > "$RUNS/current"
  # The lock passes to the detached run, which takes it again
  exec 8>&-
  systemd-run --quiet --collect --unit="blot-deploy-$id" --description="blot-deploy $(short "$1")" \
    --setenv=HOME=/root --setenv=RUN_DETACHED=1 --setenv=RUN_ID="$id" --setenv=RUN_SHA="$1" --setenv=RUN_MODE="$MODE" \
    --setenv=RUN_KEY="$KEY" --setenv=RUN_FROM="$FROM" --setenv=RUN_SKIP_CI="$2" \
    --setenv=RUN_SKIP_REASON="$3" --setenv=RUN_CUSTOM="$4" --setenv=RUN_HOST_CYCLE=0 \
    --setenv=BLOT_DEPLOY_STATE="$STATE" --setenv=BLOT_DEPLOY_HISTORY="$HISTORY" \
    --setenv=BLOT_DEPLOY_RUNS="$RUNS" --setenv=BLOT_DEPLOY_LOCK="$LOCK" \
    --setenv=BLOT_DEPLOY_REPO_URL="$REPO_URL" --setenv=BLOT_DEPLOY_API="$API" \
    --setenv=BLOT_DEPLOY_REGISTRY="$REGISTRY" --setenv=BLOT_DEPLOY_POLL="$POLL" \
    --setenv=BLOT_DEPLOY_IMAGE_POLL="$IMAGE_POLL" --setenv=BLOT_DEPLOY_TOKEN_FILE="$TOKEN_FILE" \
    --setenv=BLOT_DEPLOY_CI_LIMIT="$CI_LIMIT" --setenv=BLOT_DEPLOY_CI_LIMIT_CUSTOM="$CI_LIMIT_CUSTOM" \
    --setenv=BLOT_DEPLOY_OLD_DEMO_MARKER="$OLD_DEMO_MARKER" \
    "$SELF" _run || die "systemd-run failed"
  say "Deploy $id started (unit blot-deploy-$id). If this connection drops it carries on: deploy status follows it."
  follow "$id"
}

# follow <run id>: prints its output until it ends, then exits with its result
follow() {
  local id="$1" pid
  for _ in $(seq 100); do
    [ ! -s "$RUNS/$id.pid" ] || break
    [ ! -s "$RUNS/$id.result" ] || break
    sleep 0.1
  done
  pid=$(cat "$RUNS/$id.pid" 2> /dev/null || true)
  trap 'kill "$TAILING" 2> /dev/null; say ""; say "Stopped following; the deploy carries on. deploy status follows it again."; exit 130' INT
  if [ -n "$pid" ] && kill -0 "$pid" 2> /dev/null; then
    tail -n +1 -f "$RUNS/$id.log" &
    TAILING=$!
    while kill -0 "$pid" 2> /dev/null && [ ! -s "$RUNS/$id.result" ]; do sleep 1; done
    # tail prints what was appended within a second
    sleep 1.5
    kill "$TAILING" 2> /dev/null || true
    wait "$TAILING" 2> /dev/null || true
  else
    cat "$RUNS/$id.log" 2> /dev/null || true
  fi
  [ "$(cat "$RUNS/$id.result" 2> /dev/null)" = ok ]
}

# ---- commands --------------------------------------------------------------

cmd_deploy() {
  local want="" skip=0 host_cycle=0 ignore_pause="" force="" skip_write="" acme="" digest="" target master custom=0 live state answer
  while [ $# -gt 0 ]; do
    case "$1" in
      --skip-checks) skip=1 ;;
      --host-cycle) host_cycle=1 ;;
      --ignore-pause) ignore_pause=1 ;;
      --force) force=1 ;;
      --skip-redis-write) skip_write=1 ;;
      --allow-acme-ca) acme=1 ;;
      --digest)
        [ $# -ge 2 ] && [[ $2 =~ ^sha256:[0-9a-f]{64}$ ]] || die "--digest takes sha256:<64 hex characters>"
        digest="$2"
        shift
        ;;
      -*) die "unknown option: $(printf %q "$1")" ;;
      *)
        [ -z "$want" ] || die "one commit at a time"
        is_sha "$1" || die "not a commit: $(printf %q "$1") (7 to 40 hex characters)"
        want="$1"
        ;;
    esac
    shift
  done
  if [ "$MODE" = agent ] && [ "$skip$host_cycle" != 00 ]; then refuse "needs the maintainer: run deploy on the host"; fi
  if [ "$host_cycle" = 0 ] && [ -n "$ignore_pause$force$skip_write$acme$digest" ]; then
    die "--digest, --ignore-pause, --force, --skip-redis-write and --allow-acme-ca go with --host-cycle"
  fi
  if [ "$skip" = 1 ] && [ "$host_cycle" = 1 ]; then die "--host-cycle never waits for CI anyway"; fi

  take_lock
  fetch_mirror
  master=$(git_m rev-parse refs/heads/master)
  if [ -n "$want" ]; then
    target=$(resolve "$want") || die "no commit $want in the clone of master (a short hash must be unique)"
  else
    target="$master"
  fi
  git_m merge-base --is-ancestor "$target" "$master" || die "commit $target is not on master"
  # As deploy.yml: master's head may still be in CI (40 min); any other commit's
  # CI should be done (2 min)
  [ "$target" = "$master" ] || custom=1

  if [ "$host_cycle" = 1 ]; then
    RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$(short "$target")-cycle" RUN_SHA="$target" RUN_MODE=cycle
    RUN_KEY="$KEY" RUN_FROM="$FROM" RUN_SKIP_CI=1 RUN_SKIP_REASON="a host cycle deploys the image the old host runs"
    RUN_CUSTOM=1 RUN_HOST_CYCLE=1 RUN_IGNORE_PAUSE="$ignore_pause" RUN_FORCE="$force" RUN_SKIP_REDIS_WRITE="$skip_write"
    RUN_ALLOW_ACME_CA="$acme" RUN_DIGEST="$digest"
    say "Host cycle deploy of $(short "$target"): $(subject "$target")"
    (cmd_run) 2>&1 | tee -a "$RUNS/$RUN_ID.log"
    exit "${PIPESTATUS[0]}"
  fi

  live=$(live_release)
  show_plan "$live" "$target"

  if [ "$MODE" = agent ]; then
    [ -n "$live" ] && git_m cat-file -e "$live^{commit}" 2> /dev/null ||
      refuse "cannot tell what is live, so cannot compare: needs the maintainer: run deploy on the host"
    [ -z "$FLAGS" ] || refuse "flagged changes since the live release: needs the maintainer: run deploy on the host"
    [ -z "$BEHIND" ] || refuse "$(short "$target") is older than the live release, which is a rollback: needs the maintainer: run deploy on the host"
    start_run "$target" 0 "" "$custom"
    return
  fi

  if [ "$skip" = 1 ]; then
    say "!!! --skip-checks: deploying WITHOUT waiting for CI to pass. Emergencies only."
  else
    state=$(ci_state "$target")
    case "$state" in
      ok) say "CI: passed" ;;
      fail\ *) say "CI: FAILED: ${state#fail }. The deploy would stop at the CI check; --skip-checks deploys anyway." ;;
      unavailable) say "CI: GitHub API unavailable (rate limited?). The deploy keeps asking." ;;
      *) say "CI: still running:${state#pending}. The deploy waits for it (up to $([ "$custom" = 1 ] && echo 2 || echo 40) min)." ;;
    esac
  fi
  [ -t 0 ] || die "nothing to confirm with: run it in a terminal (ssh -t)"
  read -r -t 600 -p "Deploy $(short "$target")? [y/N] " answer || answer=""
  [[ $answer =~ ^[yY] ]] || die "not deployed"
  if [ "$skip" = 1 ]; then
    start_run "$target" 1 "--skip-checks" "$custom"
  else
    start_run "$target" 0 "" "$custom"
  fi
}

cmd_rollback() {
  [ $# = 0 ] || die "rollback takes no arguments: to deploy a given commit, deploy <sha>"
  local live target answer
  take_lock
  fetch_mirror
  live=$(live_release)
  [ -n "$live" ] || die "cannot tell what is live"
  target=$(previous_release "$live")
  [ -n "$target" ] || die "no earlier successful deploy in $HISTORY: deploy <sha> instead"
  git_m merge-base --is-ancestor "$target" refs/heads/master || die "commit $target is not on master"
  say "Rolling back to the release live before this one."
  show_plan "$live" "$target"
  [ -t 0 ] || die "nothing to confirm with: run it in a terminal (ssh -t)"
  read -r -t 600 -p "Roll back to $(short "$target")? [y/N] " answer || answer=""
  [[ $answer =~ ^[yY] ]] || die "not deployed"
  start_run "$target" 1 "a rollback to a release that was live before" 1
}

cmd_status() {
  local id
  [ -r "$RUNS/current" ] || die "no deploy has run yet"
  id=$(sed -n 's/^run //p' "$RUNS/current")
  [[ $id =~ ^[0-9A-Za-z-]+$ ]] || die "cannot read $RUNS/current"
  cat "$RUNS/current"
  say ""
  follow "$id" && say "Result: ok" || {
    say "Result: $(cat "$RUNS/$id.result" 2> /dev/null || echo "unknown (did the run die?)")"
    exit 1
  }
}

cmd_log() {
  [ -r "$HISTORY" ] || die "no deploys logged yet"
  tail -n 20 "$HISTORY"
}

main() {
  [ "$(id -u)" = 0 ] || die "run it as root: sudo blot-deploy, or deploy in ec2-user's shell"
  MODE=maintainer
  ARGS=("$@")
  if [ "${1:-}" = --agent ]; then
    [ $# = 1 ] || refuse "--agent takes nothing else: the command comes from SSH_ORIGINAL_COMMAND"
    MODE=agent
    parse_agent_command "${SSH_ORIGINAL_COMMAND-}"
  fi
  set -- "${ARGS[@]}"
  identify
  local cmd=deploy
  if [ $# -gt 0 ] && ! is_sha "$1" && [[ $1 != --* ]]; then
    cmd="$1"
    shift
  fi
  case "$cmd" in
    deploy) cmd_deploy "$@" ;;
    rollback) cmd_rollback "$@" ;;
    status) cmd_status ;;
    log) cmd_log ;;
    _run)
      [ "$MODE" = maintainer ] && [ "${RUN_DETACHED:-}" = 1 ] || die "_run is for systemd-run"
      cmd_run
      ;;
    help | -h) usage ;;
    *) die "unknown command: $(printf %q "$cmd") (deploy [<sha>], rollback, status, log)" ;;
  esac
}

main "$@"
