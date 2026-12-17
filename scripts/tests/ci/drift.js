// Warns when a test job's measured spec seconds stray from timings.json, so
// the plan's lane balance doesn't quietly rot as specs are added and slowed
// down. run-lanes.sh calls it with the job's merged per-file seconds on runs
// without nyc (nyc slows every spec down, so its times don't compare).
//
// Usage: node scripts/tests/ci/drift.js <measured.json>
// Prints one line, and a GitHub warning annotation when the job's measured
// total differs from the planned total for the same files by more than
// THRESHOLD, or when untimed files took more than UNTIMED_SECONDS. Always
// exits 0: a stale timings.json slows CI down but breaks nothing.

const fs = require("fs");
const timings = require("./timings.json");

// Spec times swing 20-30% between runs with the load on the runner, so this
// only catches real rot: the file was 2.3 times out when it was last noticed.
const THRESHOLD = 0.4;
const UNTIMED_SECONDS = 30;

const measured = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));

let measuredTotal = 0;
let plannedTotal = 0;
let untimedSeconds = 0;
let untimed = 0;

for (const [file, seconds] of Object.entries(measured)) {
  if (timings[file] === undefined) {
    untimed++;
    untimedSeconds += seconds;
    continue;
  }
  measuredTotal += seconds;
  plannedTotal += timings[file];
}

const drift = plannedTotal ? measuredTotal / plannedTotal - 1 : 0;
const percent = Math.round(drift * 100);

console.log(
  `Spec seconds: ${Math.round(measuredTotal)}s measured against ${Math.round(plannedTotal)}s in timings.json (${percent >= 0 ? "+" : ""}${percent}%); ${untimed} untimed files took ${Math.round(untimedSeconds)}s`
);

// A pull request leaves timings.json alone (it is refreshed weekly on
// master), so a new spec file being untimed there is expected
const pullRequest = process.env.GITHUB_EVENT_NAME === "pull_request";

if (
  !pullRequest &&
  (Math.abs(drift) > THRESHOLD || untimedSeconds > UNTIMED_SECONDS)
) {
  console.log(
    "::warning title=timings.json is stale::This job's specs took " +
      `${percent >= 0 ? "+" : ""}${percent}% against timings.json, and ` +
      `untimed files took ${Math.round(untimedSeconds)}s, so the test lanes ` +
      "finish unevenly. Refresh it with scripts/tests/ci/refresh-timings.js."
  );
}
