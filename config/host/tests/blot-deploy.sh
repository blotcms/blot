#!/bin/bash
# Runs config/host/scripts/blot-deploy.sh in an Amazon Linux 2023 container,
# against a local git repository standing in for GitHub, and stubs for docker,
# curl (GitHub's API), systemd-run (the container has no systemd) and
# blue-green.sh (a stand-in committed to the stand-in repository, since
# blot-deploy runs the one at the target commit). git, node, flock, sudo and
# setup-deploy-user.sh's sudoers rule are real.
#
# Needs docker. Usage: config/host/tests/blot-deploy.sh
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../../.." && pwd)
NAME=blot-deploy-test
FAILED=0

cleanup() { docker rm -f "$NAME" > /dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

ok() { echo "ok - $*"; }
fail() { echo "FAILED - $*"; FAILED=1; }
check() { # check <description> <command...>
  local what=$1
  shift
  if "$@"; then ok "$what"; else fail "$what"; fi
}
in_ct() { docker exec "$NAME" bash -c "$1"; }

docker run -d --init --name "$NAME" -v "$REPO:/repo:ro" amazonlinux:2023 sleep 3600 > /dev/null
docker exec "$NAME" dnf install -y -q git-core nodejs22 util-linux sudo shadow-utils openssh procps-ng tar findutils > /dev/null

# blot-deploy, the stubs, and the environment every run gets: everything in
# /tmp/t, and the stand-in repository instead of GitHub
in_ct 'install -m 755 /repo/config/host/scripts/blot-deploy.sh /usr/local/bin/blot-deploy
mkdir -p /tmp/fake
cat > /usr/local/bin/docker <<"EOF"
#!/bin/bash
echo "docker $*" >> /tmp/fake/docker.log
case "$1 $2" in
  "inspect blot-blue") [ ! -s /tmp/fake/release ] || echo "BLOT_RELEASE_ID=$(cat /tmp/fake/release)"; echo "HOME=/home/node" ;;
  "inspect blot-green") echo "HOME=/home/node" ;;
  "manifest inspect") exit 0 ;;
  "pull --quiet") echo "sha256:pulled" ;;
  "image inspect") echo "ghcr.io/blotcms/blot@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ;;
esac
exit 0
EOF
cat > /usr/local/bin/curl <<"EOF"
#!/bin/bash
cat > /tmp/fake/curl-config
echo "curl $*" >> /tmp/fake/curl.log
[ ! -e /tmp/fake/api-down ] || exit 22
cat /tmp/fake/runs.json
EOF
cat > /usr/local/bin/systemd-run <<"EOF"
#!/bin/bash
envs=()
while [[ $1 == --* ]]; do
  case $1 in --setenv=*) envs+=("${1#--setenv=}") ;; esac
  shift
done
echo "systemd-run $*" >> /tmp/fake/systemd-run.log
setsid env "${envs[@]}" "$@" < /dev/null > /dev/null 2>&1 &
EOF
chmod +x /usr/local/bin/docker /usr/local/bin/curl /usr/local/bin/systemd-run
cat > /tmp/env <<"EOF"
export BLOT_DEPLOY_REPO_URL=file:///srv/origin BLOT_DEPLOY_STATE=/tmp/t/state BLOT_DEPLOY_HISTORY=/tmp/t/history.log
export BLOT_DEPLOY_RUNS=/tmp/t/runs BLOT_DEPLOY_LOCK=/tmp/t/lock BLOT_DEPLOY_POLL=0 BLOT_DEPLOY_IMAGE_POLL=0
export BLOT_DEPLOY_TOKEN_FILE=/tmp/t/none SSH_CLIENT="203.0.113.9 50000 22"
export BLOT_DEPLOY_OLD_DEMO_MARKER=/tmp/t/old-demo-marker.json BLOT_DEPLOY_LOCK_WAIT=1
EOF
mkdir -p /tmp/t'

# The stand-in repository: C1 (live), C2 (master), then C3, which changes a
# flagged path, and a commit on another branch
in_ct 'set -e
git config --global user.email t@example.com; git config --global user.name t; git config --global init.defaultBranch master
mkdir -p /srv/origin && cd /srv/origin && git init -q
mkdir -p proxy/deploy scripts/deploy app config/host
cat > proxy/deploy/blue-green.sh <<"EOF"
#!/bin/bash
echo "blue-green $* ignore_pause=${PROXY_DEPLOY_IGNORE_PAUSE:-} force=${PROXY_DEPLOY_FORCE:-} skip_write=${PROXY_VERIFY_SKIP_REDIS_WRITE:-} acme=${PROXY_ALLOW_ACME_CA:-} settings=$(cat "$(dirname "$0")/unit-settings.env")" >> /tmp/fake/blue-green.log
exit "$(cat /tmp/fake/blue-green-exit 2> /dev/null || echo 0)"
EOF
echo "# deploys <repository>:<sha>@sha256:<digest>" > proxy/deploy/common.sh
echo "process.stdout.write(\"UNIT_MEMORY=1g\\n\");" > scripts/deploy/unit-settings.js
echo one > app/file && git add -A && git commit -qm "First"
echo two > app/file && git commit -qam "Second"
git checkout -q -b side && echo side > app/file && git commit -qam "Side" && git checkout -q master
echo three > app/file && echo x > config/host/thing && git add -A && git commit -qm "Third, flagged"
git branch -q c3 && git reset -q --hard HEAD~1'
C1=$(in_ct 'git -C /srv/origin rev-parse master~1')
C2=$(in_ct 'git -C /srv/origin rev-parse master')
C3=$(in_ct 'git -C /srv/origin rev-parse c3')
SIDE=$(in_ct 'git -C /srv/origin rev-parse side')

ci() { # ci <conclusion of node>: every required workflow completed
  in_ct "printf '{\"workflow_runs\":[%s]}' '{\"name\":\"node\",\"status\":\"completed\",\"conclusion\":\"$1\",\"run_attempt\":1,\"html_url\":\"https://example.com/node\"},{\"name\":\"app-e2e\",\"status\":\"completed\",\"conclusion\":\"success\",\"run_attempt\":1,\"html_url\":\"u\"},{\"name\":\"unit-image\",\"status\":\"completed\",\"conclusion\":\"success\",\"run_attempt\":1,\"html_url\":\"u\"}' > /tmp/fake/runs.json"
}
agent() { # agent <SSH_ORIGINAL_COMMAND> <output file in the container>: as the forced command runs it, minus sudo
  docker exec -e "SSH_ORIGINAL_COMMAND=$1" "$NAME" bash -c ". /tmp/env; blot-deploy --agent > $2 2>&1"
}
reset_fakes() { in_ct 'rm -f /tmp/fake/*.log /tmp/fake/blue-green-exit /tmp/pwned'; }
ci success
in_ct "echo $C1 > /tmp/fake/release"

echo "# Agent mode: only deploy, deploy <sha>, status and log"
for bad in 'deploy; rm -rf /' 'deploy $(touch /tmp/pwned)' 'deploy `touch /tmp/pwned`' "deploy $C2 && touch /tmp/pwned" \
  'deploy abc' 'deploy ../../etc' 'status; id' 'log | sh' $'deploy\ntouch /tmp/pwned' 'sh' '' 'deploy --host-cycle' \
  "deploy $C2 extra" '_run' 'deploy master'; do
  if agent "$bad" /tmp/out; then fail "refuses $(printf %q "$bad")"; else ok "refuses $(printf %q "$bad")"; fi
done
check "and runs nothing of them" in_ct '[ ! -e /tmp/pwned ] && [ ! -e /tmp/t/state ] && [ ! -e /tmp/fake/systemd-run.log ]'
agent "deploy $C2 --skip-checks" /tmp/out || true
check "--skip-checks needs the maintainer" in_ct 'grep -q "skip-checks needs the maintainer: run deploy on the host" /tmp/out'
agent rollback /tmp/out || true
check "rollback needs the maintainer" in_ct 'grep -q "rollback needs the maintainer: run deploy on the host" /tmp/out'

echo "# Through sudo, as the deploy user, with setup-deploy-user.sh's rule"
in_ct 'groupadd -f docker; useradd -m -s /bin/bash -G docker deploy; mkdir -p /home/deploy/.ssh
echo "command=\"anything\" ssh-ed25519 AAAAold github-actions-deploy" > /home/deploy/.ssh/authorized_keys
chown -R deploy:deploy /home/deploy/.ssh; chmod 700 /home/deploy/.ssh; chmod 600 /home/deploy/.ssh/authorized_keys
runuser -u deploy -- touch /tmp/blot-proxy-deploy.lock /home/deploy/demo-folders.json
ssh-keygen -q -t ed25519 -N "" -C agent -f /tmp/agent'
check "setup-deploy-user.sh runs with the agent key" in_ct 'bash /repo/scripts/deploy/setup-deploy-user.sh "$(cat /tmp/agent.pub)" > /tmp/setup.out 2>&1 || { cat /tmp/setup.out; exit 1; }'
check "authorized_keys is the agent key alone, restricted" in_ct '
  [ "$(grep -vc "^#" /home/deploy/.ssh/authorized_keys)" = 1 ] &&
  grep -qxF "restrict,command=\"sudo -n /usr/local/bin/blot-deploy --agent\" $(cat /tmp/agent.pub)" /home/deploy/.ssh/authorized_keys &&
  ! grep -q AAAAold /home/deploy/.ssh/authorized_keys'
check "the key and its directory belong to root, readable by sshd" in_ct '
  [ "$(stat -c "%U:%G %a" /home/deploy/.ssh)" = "root:root 755" ] &&
  [ "$(stat -c "%U:%G %a" /home/deploy/.ssh/authorized_keys)" = "root:root 644" ]'
check "the proxy deploy lock belongs to root now" in_ct '[ "$(stat -c %U /tmp/blot-proxy-deploy.lock)" = root ]'
check "it lists what deploys left in the home directory" in_ct 'grep -q "no longer used: .*demo-folders.json" /tmp/setup.out'
check "deploy is no longer in the docker group" in_ct '! id -nG deploy | grep -qw docker'
check "visudo accepts the rule" in_ct 'visudo -cqf /etc/sudoers.d/blot-deploy && [ "$(stat -c %a /etc/sudoers.d/blot-deploy)" = 440 ]'
check "running it again changes nothing" in_ct 'sum=$(sha256sum /home/deploy/.ssh/authorized_keys /etc/sudoers.d/blot-deploy); bash /repo/scripts/deploy/setup-deploy-user.sh > /dev/null 2>&1 && [ "$sum" = "$(sha256sum /home/deploy/.ssh/authorized_keys /etc/sudoers.d/blot-deploy)" ]'
check "without a key the keys there stay, restricted" in_ct '
  echo "ssh-ed25519 AAAAsecond second" >> /home/deploy/.ssh/authorized_keys; bash /repo/scripts/deploy/setup-deploy-user.sh > /dev/null 2>&1 &&
  grep -qxF "restrict,command=\"sudo -n /usr/local/bin/blot-deploy --agent\" ssh-ed25519 AAAAsecond second" /home/deploy/.ssh/authorized_keys'
check "deploy may run blot-deploy --agent, and the request reaches it" in_ct '
  out=$(runuser -u deploy -- env "SSH_ORIGINAL_COMMAND=deploy; id" sudo -n /usr/local/bin/blot-deploy --agent 2>&1); echo "$out" | grep -q "not allowed"'
check "and status reaches it as status" in_ct '
  out=$(runuser -u deploy -- env SSH_ORIGINAL_COMMAND=status sudo -n /usr/local/bin/blot-deploy --agent 2>&1); echo "$out" | grep -q "no deploy has run yet"'
check "deploy may not run blot-deploy any other way" in_ct '! runuser -u deploy -- sudo -n /usr/local/bin/blot-deploy deploy 2> /dev/null'
check "nor anything else as root" in_ct '! runuser -u deploy -- sudo -n id 2> /dev/null'

echo "# Commits"
reset_fakes
agent "deploy $SIDE" /tmp/out && fail "a commit that is not on master is refused" || ok "a commit that is not on master is refused"
check "and says so" in_ct "grep -q 'is not on master' /tmp/out"
agent "deploy 1234567" /tmp/out && fail "an unknown commit is refused" || ok "an unknown commit is refused"
check "nothing was deployed" in_ct '[ ! -e /tmp/fake/blue-green.log ] && [ ! -e /tmp/fake/systemd-run.log ]'

echo "# An agent deploys master's head"
reset_fakes
in_ct 'mkdir -p /tmp/t/runs; for i in $(seq 60); do touch -d "-1 day" /tmp/t/runs/old-$i.log /tmp/t/runs/old-$i.result; done; echo "{\"bees\":\"x\"}" > /tmp/t/old-demo-marker.json'
in_ct 'ssh-keygen -q -t ed25519 -N "" -f /tmp/k && echo "publickey $(cut -d" " -f1,2 /tmp/k.pub)" > /tmp/auth'
check "the deploy succeeds" docker exec -e SSH_ORIGINAL_COMMAND=deploy -e SSH_USER_AUTH=/tmp/auth "$NAME" bash -c ". /tmp/env; blot-deploy --agent > /tmp/out 2>&1 || { cat /tmp/out; exit 1; }"
check "it lists the commits since the live one" in_ct 'grep -q "1 commit(s) since the live release" /tmp/out && grep -q "Second" /tmp/out'
check "it ran detached, through systemd-run" in_ct 'grep -q "blot-deploy _run" /tmp/fake/systemd-run.log'
check "it waited for CI through GitHub's API, with no token" in_ct "grep -q 'actions/runs?head_sha=$C2' /tmp/fake/curl.log && ! grep -q Authorization /tmp/fake/curl-config"
check "it deployed the image by digest, with the tag for the commit" in_ct "grep -q '^blue-green ghcr.io/blotcms/blot:$C2@sha256:a\{64\} ' /tmp/fake/blue-green.log"
check "with the unit settings from the target commit's unit-settings.js" in_ct 'grep -q "settings=UNIT_MEMORY=1g" /tmp/fake/blue-green.log'
check "and none of the host cycle's settings" in_ct 'grep -q "ignore_pause= force= skip_write= " /tmp/fake/blue-green.log'
check "it sent the deployed email, saying who" in_ct "grep -q 'exec .*deployed-email.js $C2 .* agent SHA256:' /tmp/fake/docker.log"
check "the follower printed the run's end" in_ct "grep -q 'deployed ${C2:0:7}' /tmp/out"
check "one log line with the mode, key, address, commit, digest and result" in_ct "
  [ \$(wc -l < /tmp/t/history.log) = 1 ] &&
  grep -qE '^[0-9T:-]+Z mode=agent key=SHA256:[A-Za-z0-9+/]+ from=203.0.113.9 sha=$C2 digest=sha256:a{64} result=ok\$' /tmp/t/history.log"
check "it took over the old demo folders' marker" in_ct 'grep -q bees /tmp/t/state/demo-folders.json'
check "it kept the last 50 runs, then added its own" in_ct '[ "$(ls /tmp/t/runs/*.log | wc -l)" = 51 ] && [ "$(ls /tmp/t/runs/old-*.result | wc -l)" = 50 ]'
check "it kept the release that was live before, for rollback" in_ct "[ \"\$(cat /tmp/t/state/previous)\" = $C1 ]"
check "the live release's scripts are kept" in_ct "[ \"\$(readlink /tmp/t/state/live)\" = releases/$C2 ] && [ -f /tmp/t/state/live/proxy/deploy/blue-green.sh ]"
agent log /tmp/out
check "log shows it" in_ct "grep -q 'sha=$C2' /tmp/out"
agent status /tmp/out
check "status shows the last run's output and result" in_ct "grep -q 'Result: ok' /tmp/out && grep -q 'Running blue-green.sh' /tmp/out"

echo "# What an agent may not deploy"
reset_fakes
in_ct "echo $C2 > /tmp/fake/release"
agent "deploy ${C1:0:9}" /tmp/out && fail "an older commit than the live one is refused" || ok "an older commit than the live one is refused"
check "as a rollback for the maintainer" in_ct 'grep -q "which is a rollback: needs the maintainer: run deploy on the host" /tmp/out'
in_ct "git -C /srv/origin checkout -q master && git -C /srv/origin reset -q --hard $C3"
agent deploy /tmp/out && fail "flagged changes are refused" || ok "flagged changes are refused"
check "and listed" in_ct 'grep -q "FLAGGED" /tmp/out && grep -q "config/host/thing" /tmp/out && grep -q "needs the maintainer: run deploy on the host" /tmp/out'
in_ct "git -C /srv/origin reset -q --hard $C2"
in_ct ': > /tmp/fake/release'
agent deploy /tmp/out && fail "an unknown live release is refused" || ok "an unknown live release is refused"
check "nothing was deployed" in_ct '[ ! -e /tmp/fake/blue-green.log ] && [ ! -e /tmp/fake/systemd-run.log ]'

echo "# CI failed"
reset_fakes
in_ct "echo $C1 > /tmp/fake/release"
ci failure
agent deploy /tmp/out && fail "a deploy with failed CI fails" || ok "a deploy with failed CI fails"
check "and says which workflow" in_ct "grep -q \"CI workflow 'node' concluded 'failure'\" /tmp/out"
check "without deploying" in_ct '[ ! -e /tmp/fake/blue-green.log ]'
check "and logs the failure" in_ct "tail -1 /tmp/t/history.log | grep -q 'sha=$C2 digest=- result=failed'"
ci success
reset_fakes
in_ct 'touch /tmp/fake/api-down'
docker exec -e SSH_ORIGINAL_COMMAND=deploy -e BLOT_DEPLOY_CI_LIMIT=0 "$NAME" bash -c '. /tmp/env; blot-deploy --agent > /tmp/out 2>&1' &&
  fail "a deploy whose CI cannot be checked fails" || ok "a deploy whose CI cannot be checked fails"
check "and blames GitHub's API, not CI" in_ct 'grep -q "GitHub.s API did not answer (rate limited?)" /tmp/out && [ ! -e /tmp/fake/blue-green.log ]'
in_ct 'rm /tmp/fake/api-down'

echo "# One deploy at a time"
reset_fakes
in_ct '(flock -o /tmp/t/lock sleep 30 > /dev/null 2>&1 & echo $! > /tmp/holder) ; sleep 0.5'
docker exec -e SSH_ORIGINAL_COMMAND=deploy "$NAME" bash -c '. /tmp/env; blot-deploy --agent > /tmp/out 2>&1; echo $? > /tmp/status' || true
check "a second deploy is refused while one holds the lock" in_ct '[ "$(cat /tmp/status)" = 3 ] && grep -q "A deploy is already running" /tmp/out'
check "and starts nothing" in_ct '[ ! -e /tmp/fake/systemd-run.log ] && [ ! -e /tmp/fake/blue-green.log ]'
docker exec -e RUN_DETACHED=1 -e RUN_SHA="$C2" -e RUN_ID=lost -e RUN_MODE=agent -e RUN_KEY=k -e RUN_FROM=f "$NAME" bash -c '. /tmp/env; blot-deploy _run' || true
check "a detached run that cannot get the lock says so" in_ct '[ "$(cat /tmp/t/runs/lost.result)" = lost-lock ] && grep -q "NOT deployed" /tmp/t/runs/lost.log && tail -1 /tmp/t/history.log | grep -q "result=lost-lock"'
in_ct 'kill "$(cat /tmp/holder)"; sleep 0.5'

echo "# A failed blue-green.sh"
reset_fakes
in_ct 'echo 1 > /tmp/fake/blue-green-exit'
agent deploy /tmp/out && fail "a failed blue-green.sh fails the deploy" || ok "a failed blue-green.sh fails the deploy"
check "logged as failed, with its digest" in_ct "tail -1 /tmp/t/history.log | grep -qE 'sha=$C2 digest=sha256:a{64} result=failed'"
check "and no email" in_ct '! grep -q deployed-email /tmp/fake/docker.log'

echo "# A host cycle's deploy"
reset_fakes
check "runs in the foreground, without CI" docker exec "$NAME" bash -c ". /tmp/env; blot-deploy deploy $C1 --host-cycle --ignore-pause --force > /tmp/out 2>&1 || { cat /tmp/out; exit 1; }"
check "with the cycle's settings" in_ct "grep -q '^blue-green ghcr.io/blotcms/blot:$C1@sha256:a\{64\} ignore_pause=1 force=1 skip_write= ' /tmp/fake/blue-green.log"
check "no CI, no email, no systemd-run" in_ct '[ ! -e /tmp/fake/curl.log ] && ! grep -q deployed-email /tmp/fake/docker.log && [ ! -e /tmp/fake/systemd-run.log ]'
check "logged as a cycle deploy" in_ct "tail -1 /tmp/t/history.log | grep -q 'mode=cycle .* sha=$C1 .* result=ok'"
docker exec "$NAME" bash -c ". /tmp/env; blot-deploy deploy $C1 --force > /tmp/out 2>&1" && fail "the cycle's settings need --host-cycle" || ok "the cycle's settings need --host-cycle"
reset_fakes
B=sha256:$(printf 'b%.0s' {1..64})
check "with the old host's digest and --allow-acme-ca" docker exec "$NAME" bash -c ". /tmp/env; blot-deploy deploy $C1 --host-cycle --digest $B --allow-acme-ca > /tmp/out 2>&1 || { cat /tmp/out; exit 1; }"
check "it pulls and deploys that digest" in_ct "grep -q 'pull --quiet ghcr.io/blotcms/blot:$C1@$B' /tmp/fake/docker.log && grep -q '^blue-green ghcr.io/blotcms/blot:$C1@$B .* acme=1 ' /tmp/fake/blue-green.log"
check "and tags it, since a fresh host has no :<sha> tag after a pull by digest" in_ct "grep -q '^docker tag ghcr.io/blotcms/blot@$B ghcr.io/blotcms/blot:$C1\$' /tmp/fake/docker.log"
docker exec "$NAME" bash -c ". /tmp/env; blot-deploy deploy $C1 --host-cycle --digest 'sha256:x;id' > /tmp/out 2>&1" && fail "a malformed digest is refused" || ok "a malformed digest is refused"

echo "# The maintainer's deploy needs a terminal to confirm"
reset_fakes
docker exec "$NAME" bash -c ". /tmp/env; blot-deploy < /dev/null > /tmp/out 2>&1" && fail "no terminal, no deploy" || ok "no terminal, no deploy"
check "it showed the plan first, and deployed nothing" in_ct 'grep -q "Target:" /tmp/out && grep -q "nothing to confirm with" /tmp/out && [ ! -e /tmp/fake/blue-green.log ]'
check "rollback finds the release before the live one" docker exec "$NAME" bash -c ". /tmp/env; echo $C1 > /tmp/fake/release; blot-deploy rollback < /dev/null > /tmp/out 2>&1; grep -q 'Target:  ${C2:0:7}' /tmp/out"
check "and still after the history is rotated" docker exec "$NAME" bash -c ". /tmp/env; : > /tmp/t/history.log; echo $C2 > /tmp/fake/release; blot-deploy rollback < /dev/null > /tmp/out 2>&1; grep -q 'Target:  ${C1:0:7}' /tmp/out"

echo "# Image references by digest in proxy/deploy/common.sh"
check "release_id reads the tag before a digest" in_ct ". /repo/proxy/deploy/common.sh; [ \"\$(release_id ghcr.io/blotcms/blot:$C1@sha256:abc)\" = $C1 ] && [ \"\$(release_id ghcr.io/blotcms/blot:$C1)\" = $C1 ] && [ \"\$(release_id ghcr.io/blotcms/blot@sha256:abc)\" = unknown ]"

[ "$FAILED" = 0 ] || { echo "Some checks failed"; exit 1; }
echo "All checks passed"
