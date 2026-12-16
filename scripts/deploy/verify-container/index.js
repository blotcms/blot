// Deploy-time verification of a freshly started unit. Run by the unit deploy
// (proxy/deploy/common.sh) via `docker exec` once the unit reports healthy, for
// the first unit of a deploy only - if it fails the deploy stops before the
// other unit is touched.
//
// Deliberately NOT part of /health or the Docker HEALTHCHECK: those run for
// the container's whole life, including crash-restarts, when the priority is
// to keep serving whatever we can. Every check here is critical - one failure
// fails the deploy.
//
// usage: node verify-container/index.js <expected BLOT_RELEASE_ID> [--skip-redis-write]
//
// --skip-redis-write is for a unit started on a read-only replica, which only
// config/host/cycle.sh does. Every other deploy proves Redis takes writes.

// The deploy script's ssh wrapper gives up after 60s and, when it does, loses
// this script's output - so the whole run has its own deadline comfortably
// under that, after which unfinished checks are reported and we exit with the
// partial report. A healthy check takes well under a second.
const CHECK_TIMEOUT = 10 * 1000;
const DEADLINE = 45 * 1000;

function withTimeout(promise, ms, name) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out after ${ms / 1000}s`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Runs every check (a failure doesn't stop the rest, so one run shows
// everything that's wrong) and returns { ok, report }.
async function runChecks(
  checks,
  context,
  timeout = CHECK_TIMEOUT,
  deadline = Date.now() + DEADLINE
) {
  const lines = [];
  let ok = true;

  for (const check of checks) {
    if (Date.now() >= deadline) {
      ok = false;
      lines.push(`  FAIL  ${check.name}: not run, ran out of time`);
      continue;
    }

    try {
      const detail = await withTimeout(
        Promise.resolve().then(() => check.run(context)),
        Math.min(timeout, Math.max(deadline - Date.now(), 1)),
        check.name
      );
      lines.push(`  PASS  ${check.name}: ${detail}`);
    } catch (err) {
      ok = false;
      lines.push(`  FAIL  ${check.name}: ${err.message}`);
    }
  }

  return { ok, report: lines.join("\n") };
}

async function main() {
  const config = require("../../../app/config");
  const createRedisClient = require("../../../app/models/redis");
  const checks = require("./checks");

  const redis = createRedisClient();
  let result;

  try {
    await withTimeout(redis.connect(), CHECK_TIMEOUT, "redis connect");
    result = await runChecks(checks, {
      config,
      redis,
      expectedRelease: process.argv[2],
      skipRedisWrite: process.argv.includes("--skip-redis-write"),
    });
  } catch (err) {
    // Without redis most checks can't say anything useful; report just this.
    result = { ok: false, report: `  FAIL  redis connect: ${err.message}` };
  } finally {
    // Bounded: a hung QUIT must not stop a passing run from exiting.
    if (redis.isOpen) {
      await withTimeout(redis.quit(), 3000, "redis quit").catch(() => {});
    }
  }

  // Failures go to stderr so they end up in the deploy script's error message.
  (result.ok ? console.log : console.error)(result.report);
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = { runChecks };
