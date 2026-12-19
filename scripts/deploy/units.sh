#!/usr/bin/env bash
#
# Deploys the units, blot-blue and blot-green, by running blot-deploy on the
# host (config/host/scripts/blot-deploy.sh), which does everything: the checks,
# the CI wait, the image digest and proxy/deploy/blue-green.sh, all from the
# host's own clone of the repository. Nothing is copied from this checkout.
#
#   npm run deploy-units [-- <commit>]
#
# is the same as `ssh blot`, then `deploy [<commit>]`: it shows what would
# change, asks, and follows the deploy. ssh -t, for the question.
#
# config/host/cycle.sh deploys to a host that isn't live yet with
# BLOT_DEPLOY_HOST_CYCLE=1, BLOT_DEPLOY_TARGET (an ssh name that reaches it as
# ec2-user, never blot) and a commit. That runs
# `blot-deploy deploy <commit> --host-cycle`, which skips CI (the image runs on
# the old host already), the demo folders and the deployed email, with:
#   BLOT_DEPLOY_DIGEST=sha256:...    --digest: the old host's image, exactly
#   PROXY_DEPLOY_IGNORE_PAUSE=1      --ignore-pause
#   PROXY_DEPLOY_FORCE=1             --force
#   PROXY_VERIFY_SKIP_REDIS_WRITE=1  --skip-redis-write
#   PROXY_ALLOW_ACME_CA=1            --allow-acme-ca
set -euo pipefail

# Plain words only: a leading - would be read as an ssh option.
TARGET="${BLOT_DEPLOY_TARGET:-blot}"
if [[ ! "$TARGET" =~ ^[A-Za-z0-9._@-]+$ || "$TARGET" == -* ]]; then
  echo "Invalid BLOT_DEPLOY_TARGET '$TARGET': use an ssh alias or user@host" >&2
  exit 1
fi

COMMIT="${1:-}"
if [ -n "$COMMIT" ] && [[ ! "$COMMIT" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
  echo "Not a commit: '$COMMIT' (7 to 40 hex characters)" >&2
  exit 1
fi

if [ "${BLOT_DEPLOY_HOST_CYCLE:-}" != 1 ]; then
  [ -z "${BLOT_DEPLOY_DIGEST:-}" ] || { echo "BLOT_DEPLOY_DIGEST goes with BLOT_DEPLOY_HOST_CYCLE=1" >&2; exit 1; }
  [ "$TARGET" = blot ] || echo "Deploying on ssh target: $TARGET"
  # shellcheck disable=SC2086 # empty, the commit must not become an argument
  exec ssh -t "$TARGET" sudo /usr/local/bin/blot-deploy deploy $COMMIT
fi

[ "$TARGET" != blot ] || { echo "A host cycle deploys to the new host, never blot: set BLOT_DEPLOY_TARGET" >&2; exit 1; }
[ -n "$COMMIT" ] || { echo "A host cycle deploy names its commit" >&2; exit 1; }
FLAGS=""
if [ -n "${BLOT_DEPLOY_DIGEST:-}" ]; then
  [[ $BLOT_DEPLOY_DIGEST =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "Invalid BLOT_DEPLOY_DIGEST '$BLOT_DEPLOY_DIGEST'" >&2; exit 1; }
  FLAGS="$FLAGS --digest $BLOT_DEPLOY_DIGEST"
fi
[ "${PROXY_DEPLOY_IGNORE_PAUSE:-}" != 1 ] || FLAGS="$FLAGS --ignore-pause"
[ "${PROXY_DEPLOY_FORCE:-}" != 1 ] || FLAGS="$FLAGS --force"
[ "${PROXY_VERIFY_SKIP_REDIS_WRITE:-}" != 1 ] || FLAGS="$FLAGS --skip-redis-write"
[ "${PROXY_ALLOW_ACME_CA:-}" != 1 ] || FLAGS="$FLAGS --allow-acme-ca"
echo "Host cycle deploy of $COMMIT to ssh target: $TARGET"
exec ssh "$TARGET" "sudo /usr/local/bin/blot-deploy deploy $COMMIT --host-cycle$FLAGS"
