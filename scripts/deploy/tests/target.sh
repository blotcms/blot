#!/usr/bin/env bash
#
# Checks which host scripts/deploy/units.sh and util/sshCommand.js ssh to
# (BLOT_DEPLOY_TARGET, default blot), and what units.sh asks blot-deploy there
# to do, with a stub ssh first on PATH that records its arguments. Needs no
# network:  bash scripts/deploy/tests/target.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$HERE/../../.."
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
cat > "$T/bin/ssh" <<'F'
#!/usr/bin/env bash
[ "$1" != -t ] || shift
echo "$1" >> "$SSH_LOG"
echo "$*" >> "$SSH_LOG.full"
F
chmod +x "$T/bin/ssh"
export PATH="$T/bin:$PATH" SSH_LOG="$T/ssh.log"
unset BLOT_DEPLOY_TARGET BLOT_DEPLOY_HOST_CYCLE BLOT_DEPLOY_DIGEST

fail=0
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected '$2', got '$3'"; fail=1; fi
}
# Each prints the exit status and leaves the ssh targets used in $SSH_LOG.
SHA=0123456789abcdef0123456789abcdef01234567
units() { : > "$SSH_LOG"; bash "$ROOT/scripts/deploy/units.sh" "${1-$SHA}" > "$T/out" 2>&1; echo $?; }
js() { : > "$SSH_LOG"; node -e 'require(process.argv[1])("echo hi").then(() => process.exit(0), e => { console.error(e.message); process.exit(1) })' "$ROOT/scripts/deploy/util/sshCommand.js" > "$T/out" 2>&1; echo $?; }
targets() { sort -u "$SSH_LOG" | tr '\n' ' '; }

check "units.sh default exits 0" 0 "$(units)"
check "units.sh default ssh target" "blot " "$(targets)"
check "units.sh default prints no target line" 0 "$(grep -c 'ssh target' "$T/out")"
check "sshCommand default exits 0" 0 "$(js)"
check "sshCommand default ssh target" "blot " "$(targets)"

# The maintainer's deploy, through blot-deploy on the host
remote() { grep -c -- "$1" "$SSH_LOG.full"; }
: > "$SSH_LOG.full"; units > /dev/null
check "units.sh runs blot-deploy deploy <commit>" 1 "$(remote "^blot sudo /usr/local/bin/blot-deploy deploy $SHA\$")"
: > "$SSH_LOG.full"; units "" > /dev/null
check "units.sh with no commit runs blot-deploy deploy" 1 "$(remote '^blot sudo /usr/local/bin/blot-deploy deploy$')"
check "units.sh refuses a commit that isn't hex" 1 "$(units 'HEAD;id')"
check "units.sh with a bad commit never runs ssh" "" "$(targets)"

# Another target without BLOT_DEPLOY_HOST_CYCLE is an ordinary deploy there
export BLOT_DEPLOY_TARGET=ec2-user@10.0.0.7
check "units.sh custom exits 0" 0 "$(units)"
check "units.sh custom ssh target" "ec2-user@10.0.0.7 " "$(targets)"
check "units.sh custom prints the target" 1 "$(grep -c 'ssh target: ec2-user@10.0.0.7' "$T/out")"
: > "$SSH_LOG.full"; units > /dev/null
check "units.sh custom without a host cycle is an ordinary deploy" 1 "$(remote "blot-deploy deploy $SHA\$")"
check "units.sh refuses a digest outside a host cycle" 1 "$(BLOT_DEPLOY_DIGEST=sha256:$(printf 'a%.0s' {1..64}) units)"

# config/host/cycle.sh's deploys to a new host, and its settings
export BLOT_DEPLOY_HOST_CYCLE=1
: > "$SSH_LOG.full"; units > /dev/null
check "units.sh host cycle runs --host-cycle, with nothing else by default" 1 "$(remote "blot-deploy deploy $SHA --host-cycle\$")"
DIGEST=sha256:$(printf 'b%.0s' {1..64})
: > "$SSH_LOG.full"; BLOT_DEPLOY_DIGEST=$DIGEST PROXY_DEPLOY_IGNORE_PAUSE=1 PROXY_DEPLOY_FORCE=1 PROXY_VERIFY_SKIP_REDIS_WRITE=1 PROXY_ALLOW_ACME_CA=1 units > /dev/null
check "units.sh passes the digest and cycle.sh's settings on" 1 "$(remote "blot-deploy deploy $SHA --host-cycle --digest $DIGEST --ignore-pause --force --skip-redis-write --allow-acme-ca\$")"
check "units.sh refuses a malformed digest" 1 "$(BLOT_DEPLOY_DIGEST='sha256:x;id' units)"
check "units.sh host cycle needs a commit" 1 "$(units '')"
check "units.sh host cycle refuses blot" 1 "$(BLOT_DEPLOY_TARGET=blot units)"
check "units.sh host cycle to blot never runs ssh" "" "$(targets)"
unset BLOT_DEPLOY_HOST_CYCLE
check "sshCommand custom exits 0" 0 "$(js)"
check "sshCommand custom ssh target" "ec2-user@10.0.0.7 " "$(targets)"

for bad in "-oProxyCommand=x" "blot;touch x" "a b" '$(id)'; do
  export BLOT_DEPLOY_TARGET="$bad"
  check "units.sh refuses '$bad'" 1 "$(units)"
  check "units.sh '$bad' never runs ssh" "" "$(targets)"
  check "sshCommand refuses '$bad'" 1 "$(js)"
  check "sshCommand '$bad' never runs ssh" "" "$(targets)"
done

exit $fail
