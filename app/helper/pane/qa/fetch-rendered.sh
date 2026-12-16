#!/usr/bin/env bash
# Downloads the latest pane-qa renders for a branch (default: the current one)
# into app/helper/pane/rendered/<os>/, so qa/diff.js and the viewer use them.
# pane-qa uploads them as artifacts on a pull request or a push to master
# instead of committing them. A branch with no pull request has no run: start
# one with `gh workflow run pane-qa.yml --ref <branch>`.
# Usage: app/helper/pane/qa/fetch-rendered.sh [branch] [os ...]
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
BRANCH=${1:-$(git branch --show-current)}
shift || true
OSES=${*:-macos windows linux}
# the latest finished run, failed or not: a failing diff still uploads its
# renders. A cancelled run (a newer push superseded it) may have none
RUN=$(gh run list --repo blotcms/blot --workflow pane-qa.yml --branch "$BRANCH" \
  --status completed --limit 20 --json databaseId,conclusion \
  --jq '[.[] | select(.conclusion != "cancelled")][0].databaseId // empty')
[ -n "$RUN" ] || {
  echo "no finished pane-qa run for $BRANCH: open a pull request, or run" >&2
  echo "  gh workflow run pane-qa.yml --ref $BRANCH" >&2
  exit 1
}
echo "pane-qa run $RUN ($BRANCH)"
FAILED=""
for os in $OSES; do
  TMP=$(mktemp -d)
  if gh run download "$RUN" --repo blotcms/blot -n "pane-qa-$os" -D "$TMP"; then
    rm -rf "app/helper/pane/rendered/$os"
    mkdir -p "app/helper/pane/rendered/$os"
    cp "$TMP"/*.png "app/helper/pane/rendered/$os/"
    echo "  $os: $(ls "$TMP"/*.png | wc -l | tr -d ' ') images"
  else
    echo "  $os: no artifact in run $RUN; rendered/$os is unchanged (stale)" >&2
    FAILED="$FAILED $os"
  fi
  rm -rf "$TMP"
done
# diff.js would otherwise compare an earlier revision's images without saying so
[ -z "$FAILED" ] || { echo "could not fetch:$FAILED" >&2; exit 1; }
