// Splits node.yml's TEST_SUITES between the CI test jobs. Each job runs a few
// lanes in parallel (scripts/tests/ci/run-lanes.sh); a lane is a sequence of
// test runner processes, each running some of one suite's spec files.
//
// Every test job runs this itself (the matrix is just the job numbers, so
// jobs needn't wait for a planning job), so the plan must be deterministic:
// it depends only on TEST_SUITES, the checked-out spec files and timings.json.
//
//  1. Each spec file is weighted by its seconds in timings.json. A file
//     missing from it gets its suite's leftover seconds split evenly (a
//     suite-level entry, keyed by the suite as written in TEST_SUITES), or
//     DEFAULT_FILE.
//  2. Suites are placed heaviest first, each suite's files longest first,
//     each file kept on a lane already running its suite while that lane is
//     within an even share of the work, else put where it finishes soonest. A
//     lane runs one process per suite it was given, each costing
//     PROCESS_OVERHEAD (container start, module loading).
//  3. A local search then evens the lanes out: it moves a file from a lane to
//     another, or swaps two files between lanes, whenever that makes both
//     lanes shorter than the longer of the two was, until nothing helps.
//  4. The lanes are dealt out to the jobs by CPU load: a lane's seconds of
//     each suite times that suite's CPU_WEIGHT (about how many cores it keeps
//     busy). Heaviest lane first, each to the job with the least load that
//     still has room, then swaps between jobs while they lower the busier
//     one's load. The lanes are about the same length, so the jobs still end
//     together, and the heavy suites (pandoc, sharp, Chromium) land on
//     different runners instead of starving each other on one.
//
// Usage (TEST_SUITES in the environment):
//   node scripts/tests/ci/plan.js --runners=10 --lanes=2 --runner=3
//     prints runner 3's lanes as JSON: [[{ suite, part, files }, ...], ...]
//   node scripts/tests/ci/plan.js --runners=10 --lanes=2
//     prints the whole plan, for reading
//   node scripts/tests/ci/plan.js --runners=10 --lanes=2 --check
//     checks every spec file is planned exactly once (exit 1 if not), and
//     prints the spread of the estimated lane times and of the jobs' CPU load
//   node scripts/tests/ci/plan.js --suites
//     prints the distinct suite paths (JSON), for node.yml's check that every
//     spec file is run
//
// TEST_SUITES format, one per line: "<path>[|<exclude>,<exclude>...]".
// Refresh timings.json from a test run: see scripts/tests/ci/README.

const fs = require("fs");
const listSpecFiles = require("../util/listSpecFiles");
const timings = require("./timings.json");
const nightly = require("./nightly.json");

const DEFAULT_FILE = 5;
const PROCESS_OVERHEAD = 6;

// Roughly how many cores a suite keeps busy while it runs, for the suites
// that use more than one: app/build converts with pandoc, resizes with sharp
// and screenshots with Chromium, app/sandbox runs Chromium, and app/blog and
// app/clients build many entries. Every other suite counts as 1. Two of these
// on one runner starved each other (processes slow to start, Redis connect
// timeouts, specs past their timeouts), so the jobs are dealt lanes by load.
const CPU_WEIGHT = {
  "app/build": 3,
  "app/sandbox": 3,
  "app/blog": 2,
  "app/clients": 2,
};
const cpuWeight = (suite) => CPU_WEIGHT[suite] || 1;

function parseArgs(argv) {
  const flags = {};
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (m) flags[m[1]] = m[2] === undefined ? true : m[2];
  }
  return flags;
}

function parseSuites(text) {
  return text
    .split("\n")
    .map((raw) => raw.replace(/^\s*-?\s*/, "").trim())
    .filter(Boolean)
    .map((line) => {
      // A ":<shards>" suffix from the old format is ignored
      const key = line.split(":")[0];
      const [suite, ...excludes] = key.split("|");
      return {
        key,
        suite,
        excludes: excludes.join(",").split(",").filter(Boolean),
      };
    });
}

// Files under a tests/ directory that declare no specs (shared helpers, fake
// servers) are left out: a process given only those would fail with "No specs
// found", and the specs that need them require them anyway.
function declaresSpecs(file) {
  return /\b(describe|it)\s*\(/.test(fs.readFileSync(file, "utf8"));
}

// Slow specs that only the nightly (and manual) run runs: see nightly.json.
// NIGHTLY=true runs everything. Otherwise "nightly" files are skipped, and so
// are the "nightlyUnlessChanged" ones unless CHANGED_FILES (a file listing
// the paths a pull request changes, one per line) has a path under one of
// the prefixes listed for them.
function skippedOutsideNightly() {
  if (process.env.NIGHTLY === "true") return () => false;
  const changed = process.env.CHANGED_FILES
    ? fs.readFileSync(process.env.CHANGED_FILES, "utf8").split("\n")
    : [];
  // A line "*" means the list of changed files may be incomplete: run them
  const everything = changed.includes("*");
  return (file) => {
    if (nightly.nightly.includes(file)) return true;
    const prefixes = nightly.nightlyUnlessChanged[file];
    return Boolean(
      prefixes &&
      !everything &&
      !changed.some((c) => prefixes.some((p) => c.startsWith(p)))
    );
  };
}

// Every path in nightly.json must be a spec file in a planned suite, so a
// rename can't quietly put a spec back on every run or leave it off the
// nightly. Returns the problems.
function nightlyProblems(suites) {
  const all = new Set(
    suites.flatMap((suite) =>
      listSpecFiles(suite.suite, suite.excludes).filter(declaresSpecs)
    )
  );
  return [...nightly.nightly, ...Object.keys(nightly.nightlyUnlessChanged)]
    .filter((file) => !all.has(file))
    .map((file) => `nightly.json: not a spec file in a planned suite: ${file}`);
}

function weighFiles(suite) {
  const skipped = skippedOutsideNightly();
  const files = listSpecFiles(suite.suite, suite.excludes).filter(
    (file) => declaresSpecs(file) && !skipped(file)
  );
  const known = files.filter((f) => timings[f] !== undefined);
  const unknown = files.length - known.length;
  const knownSeconds = known.reduce((sum, f) => sum + timings[f], 0);
  const fallback =
    timings[suite.key] !== undefined && unknown
      ? Math.max(1, (timings[suite.key] - knownSeconds) / unknown)
      : DEFAULT_FILE;
  return files.map((file) => ({
    file,
    seconds: timings[file] !== undefined ? timings[file] : fallback,
  }));
}

// A lane's time after losing file `out` and gaining file `into` (either may
// be null): the files' seconds plus PROCESS_OVERHEAD for each suite it ends
// up running.
function laneTime(lane, out, into) {
  const per = new Map();
  for (const [suite, files] of lane.bySuite)
    per.set(suite, {
      n: files.length,
      seconds: files.reduce((sum, f) => sum + f.seconds, 0),
    });
  if (out) {
    const e = per.get(out.suite);
    e.n--;
    e.seconds -= out.seconds;
  }
  if (into) {
    if (!per.has(into.suite)) per.set(into.suite, { n: 0, seconds: 0 });
    const e = per.get(into.suite);
    e.n++;
    e.seconds += into.seconds;
  }
  let total = 0;
  for (const e of per.values())
    if (e.n > 0) total += PROCESS_OVERHEAD + e.seconds;
  return total;
}

function take(lane, f) {
  const files = lane.bySuite.get(f.suite);
  files.splice(files.indexOf(f), 1);
  if (!files.length) lane.bySuite.delete(f.suite);
}

function give(lane, f) {
  if (!lane.bySuite.has(f.suite)) lane.bySuite.set(f.suite, []);
  lane.bySuite.get(f.suite).push(f);
}

// Local search on the greedy placement: for the longest lane first, find the
// move of one of its files to another lane, or swap with one of that lane's
// files, that leaves both lanes shorter than it was (the best such, by the
// longer of the two), and make it. Each change shortens a lane without
// lengthening any beyond it, so the sorted lane times only ever decrease and
// the search ends; MAX_STEPS is a backstop.
const MAX_STEPS = 5000;
function balance(lanes) {
  for (const lane of lanes) lane.seconds = laneTime(lane);
  for (let step = 0; step < MAX_STEPS; step++) {
    let done = true;
    const order = lanes
      .map((lane, i) => ({ lane, i }))
      .sort((a, b) => b.lane.seconds - a.lane.seconds || a.i - b.i);
    for (const { lane } of order) {
      let best = null;
      const consider = (other, f, g, newLane, newOther) => {
        const worst = Math.max(newLane, newOther);
        if (worst >= lane.seconds - 1e-9) return;
        if (!best || worst < best.worst - 1e-9)
          best = { other, f, g, newLane, newOther, worst };
      };
      for (const other of lanes) {
        if (other === lane) continue;
        for (const f of [...lane.bySuite.values()].flat()) {
          consider(
            other,
            f,
            null,
            laneTime(lane, f, null),
            laneTime(other, null, f)
          );
          for (const g of [...other.bySuite.values()].flat())
            consider(other, f, g, laneTime(lane, f, g), laneTime(other, g, f));
        }
      }
      if (best) {
        take(lane, best.f);
        give(best.other, best.f);
        if (best.g) {
          take(best.other, best.g);
          give(lane, best.g);
        }
        lane.seconds = laneTime(lane);
        best.other.seconds = laneTime(best.other);
        done = false;
        break;
      }
    }
    if (done) return;
  }
}

function plan(suites, runners, lanesPerRunner) {
  const lanes = Array.from({ length: runners * lanesPerRunner }, () => ({
    seconds: 0,
    bySuite: new Map(),
  }));

  // A file stays with its suite - on the lightest lane already running it -
  // while that lane stays within an even share of the work; otherwise it goes
  // where it would finish soonest, counting PROCESS_OVERHEAD if that lane has
  // to start a process for its suite. Ties go to the lower lane, and suites
  // and files are ordered by name too, so every job computes the same plan.
  // Heaviest suite first, then each suite's files longest first, so a suite's
  // files are placed together and fill the lanes it already runs on.
  const bySeconds = (a, b) =>
    b.seconds - a.seconds || (a.name < b.name ? -1 : 1);
  const files = suites
    .map((suite) => {
      const weighed = weighFiles(suite).map((f) => ({
        ...f,
        name: f.file,
        suite: suite.suite,
      }));
      return {
        name: suite.key,
        files: weighed,
        seconds: weighed.reduce((t, f) => t + f.seconds, 0),
      };
    })
    .sort(bySeconds)
    .flatMap((suite) => suite.files.sort(bySeconds));

  const processes = new Set(files.map((f) => f.suite)).size;
  const work = files.reduce((sum, f) => sum + f.seconds, 0);
  const share = (work + processes * PROCESS_OVERHEAD) / lanes.length;
  const endOn = (lane, f) =>
    lane.seconds +
    f.seconds +
    (lane.bySuite.has(f.suite) ? 0 : PROCESS_OVERHEAD);

  for (const f of files) {
    let best = null;
    for (const lane of lanes)
      if (lane.bySuite.has(f.suite) && endOn(lane, f) <= share)
        if (!best || lane.seconds < best.seconds) best = lane;
    if (!best)
      for (const lane of lanes)
        if (!best || endOn(lane, f) < endOn(best, f)) best = lane;
    const end = endOn(best, f);
    if (!best.bySuite.has(f.suite)) best.bySuite.set(f.suite, []);
    best.bySuite.get(f.suite).push(f);
    best.seconds = end;
  }

  balance(lanes);
  const seconds = new Map(files.map((f) => [f.file, f.seconds]));

  // Label each suite's processes "i/n" across all lanes, for the logs
  const partCount = {};
  for (const lane of lanes)
    for (const suite of lane.bySuite.keys())
      partCount[suite] = (partCount[suite] || 0) + 1;
  const partIndex = {};
  const planned = lanes
    .filter((lane) => lane.bySuite.size)
    .map((lane) => ({
      seconds: lane.seconds,
      items: [...lane.bySuite.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([suite, laneFiles]) => {
          partIndex[suite] = (partIndex[suite] || 0) + 1;
          const part = `${partIndex[suite]}/${partCount[suite]}`;
          return {
            name: `${suite} ${part}`,
            suite,
            part,
            files: laneFiles.map((f) => f.file).sort(),
          };
        }),
    }));

  // Deal the lanes out to the jobs by CPU load, so the heavy suites don't
  // pile up on one runner and starve each other: heaviest lane first, each to
  // the job with the least load so far that still has room for a lane. Lanes
  // are already about the same length, so the jobs still end together.
  for (const lane of planned)
    lane.load = lane.items.reduce(
      (sum, item) =>
        sum +
        item.files.reduce((s, file) => s + seconds.get(file), 0) *
          cpuWeight(item.suite),
      0
    );
  const byRunner = Array.from({ length: runners }, () => []);
  const runnerLoad = new Array(runners).fill(0);
  planned
    .map((lane, i) => ({ lane, i }))
    .sort(
      (a, b) =>
        b.lane.load - a.lane.load ||
        b.lane.seconds - a.lane.seconds ||
        a.i - b.i
    )
    .forEach(({ lane }) => {
      let best = -1;
      for (let r = 0; r < runners; r++) {
        if (byRunner[r].length >= lanesPerRunner) continue;
        if (best < 0 || runnerLoad[r] < runnerLoad[best] - 1e-9) best = r;
      }
      byRunner[best].push(lane);
      runnerLoad[best] += lane.load;
    });
  // Then swap lanes between two jobs whenever that lowers the busier one's
  // load, until no swap helps (each swap lowers the sorted loads, so it ends)
  for (let improved = true; improved;) {
    improved = false;
    for (let a = 0; a < runners && !improved; a++)
      for (let b = 0; b < runners && !improved; b++) {
        if (runnerLoad[a] <= runnerLoad[b]) continue;
        for (let i = 0; i < byRunner[a].length && !improved; i++)
          for (let j = 0; j < byRunner[b].length && !improved; j++) {
            const delta = byRunner[a][i].load - byRunner[b][j].load;
            if (delta <= 1e-9 || runnerLoad[b] + delta >= runnerLoad[a] - 1e-9)
              continue;
            [byRunner[a][i], byRunner[b][j]] = [byRunner[b][j], byRunner[a][i]];
            runnerLoad[a] -= delta;
            runnerLoad[b] += delta;
            improved = true;
          }
      }
  }
  for (const runnerLanes of byRunner)
    runnerLanes.sort((a, b) => b.seconds - a.seconds);
  return byRunner;
}

if (require.main === module) {
  const flags = parseArgs(process.argv.slice(2));
  const suites = parseSuites(process.env.TEST_SUITES || "");
  if (!suites.length) throw new Error("TEST_SUITES is empty");

  if (flags.suites) {
    console.log(
      JSON.stringify([...new Set(suites.map((s) => s.suite))].sort())
    );
    process.exit(0);
  }

  const stale = nightlyProblems(suites);
  if (stale.length) {
    console.error(stale.join("\n"));
    process.exit(1);
  }

  const runners = parseInt(flags.runners, 10);
  const lanes = parseInt(flags.lanes, 10);
  if (!(runners >= 1) || !(lanes >= 1))
    throw new Error("Pass --runners=N --lanes=N");
  const byRunner = plan(suites, runners, lanes);

  // Checks every spec file is planned exactly once; returns the summary
  const check = () => {
    const seen = new Map();
    const times = [];
    for (const runnerLanes of byRunner)
      for (const lane of runnerLanes) {
        times.push(lane.seconds);
        for (const item of lane.items)
          for (const file of item.files)
            seen.set(file, (seen.get(file) || 0) + 1);
      }
    const expected = new Set(
      suites.flatMap((s) => weighFiles(s).map((f) => f.file))
    );
    const problems = [
      ...[...expected]
        .filter((f) => !seen.has(f))
        .map((f) => `not planned: ${f}`),
      ...[...seen]
        .filter(([, n]) => n > 1)
        .map(([f, n]) => `planned ${n} times: ${f}`),
      ...[...seen.keys()]
        .filter((f) => !expected.has(f))
        .map((f) => `unexpected: ${f}`),
    ];
    if (problems.length) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const loads = byRunner.map((runnerLanes) =>
      runnerLanes.reduce((sum, lane) => sum + lane.load, 0)
    );
    return (
      `${seen.size} spec files each planned once; ${times.length} lanes, ` +
      `longest ~${Math.round(Math.max(...times))}s, average ~${Math.round(avg)}s; ` +
      `CPU load per job ~${Math.round(Math.min(...loads))}-${Math.round(Math.max(...loads))}, ` +
      // A runner has 4 vCPUs: past about 3 cores the busiest job starves
      // (see "The lanes are dealt out" in scripts/tests/ci/README)
      `busiest job ~${(Math.max(...loads) / Math.max(...times)).toFixed(1)} cores`
    );
  };

  const describeRunner = (r) => {
    const runnerLanes = byRunner[r];
    const longest = Math.max(0, ...runnerLanes.map((l) => l.seconds));
    const load = runnerLanes.reduce((sum, lane) => sum + lane.load, 0);
    return [
      `runner ${r + 1} (~${Math.round(longest)}s, load ~${Math.round(load)}):`,
      ...runnerLanes.map(
        (lane, i) =>
          `  lane ${i + 1} (~${Math.round(lane.seconds)}s): ` +
          lane.items.map((p) => p.name).join(", ")
      ),
    ].join("\n");
  };

  if (flags.check) {
    console.log(check());
    process.exit(0);
  }

  if (flags.runner) {
    // A job gets its lanes (stdout) and, on stderr for the log, the check and
    // its own share of the plan, from this one run
    console.error(check());
    const r = parseInt(flags.runner, 10) - 1;
    if (byRunner[r]) console.error(describeRunner(r));
    const mine = byRunner[r] || [];
    console.log(
      JSON.stringify(
        mine.map((lane) =>
          lane.items.map(({ suite, part, files }) => ({ suite, part, files }))
        )
      )
    );
  } else {
    byRunner.forEach((_, r) => console.log(describeRunner(r)));
  }
}

module.exports = { parseSuites, plan, weighFiles };
