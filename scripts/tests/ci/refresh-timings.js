// Refreshes timings.json from a CI run's measured spec seconds, the weekly
// job described in scripts/tests/ci/README. Pull requests leave timings.json
// alone: plan.js gives a file it hasn't timed its suite's average, and every
// pull request adding its own line made the file conflict on every merge.
//
// Usage: node scripts/tests/ci/refresh-timings.js <run id>
//   Takes a `node` run without nyc (a pull request's, or master's after a
//   merge; the nightly run collects coverage, which slows every spec down).
//   Downloads its timings-* artifacts, takes their seconds over the old
//   ones, drops files that are no longer spec files in a planned suite and
//   sets each suite's entry (its fallback) to the sum of its files' seconds.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const listSpecFiles = require("../util/listSpecFiles");
const { parseSuites } = require("./plan");

const ROOT = path.resolve(__dirname, "../../..");
const TIMINGS = path.join(__dirname, "timings.json");

function testSuites() {
  const workflow = fs.readFileSync(
    path.join(ROOT, ".github/workflows/node.yml"),
    "utf8"
  );
  const match = workflow.match(/TEST_SUITES: \|\n((?:\s{4,}.*\n)+)/);
  if (!match) throw new Error("No TEST_SUITES in node.yml");
  return parseSuites(match[1]);
}

function measured(runID) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-timings-"));
  try {
    execFileSync(
      "gh",
      [
        "run",
        "download",
        runID,
        "--repo",
        "blotcms/blot",
        "-p",
        "timings-*",
        "-D",
        dir,
      ],
      { stdio: "inherit" }
    );
    const seconds = {};
    for (const job of fs.readdirSync(dir)) {
      for (const file of fs.readdirSync(path.join(dir, job))) {
        if (!file.endsWith(".json")) continue;
        Object.assign(
          seconds,
          JSON.parse(fs.readFileSync(path.join(dir, job, file), "utf8"))
        );
      }
    }
    return seconds;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const round = (seconds) => Math.round(seconds * 10) / 10;

// As jq -S wrote it before: sorted keys, two spaces, one decimal place
function format(timings) {
  const lines = Object.keys(timings)
    .sort()
    .map((key) => `  ${JSON.stringify(key)}: ${timings[key].toFixed(1)}`);
  return "{\n" + lines.join(",\n") + "\n}\n";
}

function main() {
  const runID = process.argv[2];
  if (!/^\d+$/.test(runID || "")) {
    console.error("Usage: node scripts/tests/ci/refresh-timings.js <run id>");
    process.exit(1);
  }

  const old = JSON.parse(fs.readFileSync(TIMINGS, "utf8"));
  const fresh = measured(runID);
  if (!Object.keys(fresh).length) throw new Error("The run has no timings");

  const suites = testSuites();
  const timings = {};
  let kept = 0;

  for (const suite of suites) {
    let sum = 0;
    for (const file of listSpecFiles(suite.suite, suite.excludes)) {
      const seconds = fresh[file] !== undefined ? fresh[file] : old[file];
      if (seconds === undefined) continue;
      timings[file] = round(seconds);
      sum += seconds;
      kept++;
    }
    timings[suite.key] = round(sum);
  }

  fs.writeFileSync(TIMINGS, format(timings));
  console.log(
    `${kept} spec files timed (${Object.keys(fresh).length} measured in run ${runID}), ` +
      `${suites.length} suite entries`
  );
}

main();
