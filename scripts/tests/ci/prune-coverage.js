// Shrinks the raw V8 coverage the nightly test processes write (one JSON file
// per process and thread, see NODE_V8_COVERAGE in run-lanes.sh) to Blot's own
// files under app/, before the files are uploaded. V8 records every script a
// process ran, Node's internals and node_modules included, which is most of
// each file. Files left with nothing are deleted.
//
// Usage: node scripts/tests/ci/prune-coverage.js <directory>
const fs = require("fs");
const path = require("path");

const dir = process.argv[2];
// The checkout is /usr/src/app in the test containers
const PREFIX = "file:///usr/src/app/app/";
const keep = (url) => url.startsWith(PREFIX) && !url.includes("/node_modules/");

let before = 0;
let after = 0;

for (const name of fs.readdirSync(dir)) {
  if (!name.endsWith(".json")) continue;
  const file = path.join(dir, name);
  before += fs.statSync(file).size;

  let coverage;
  try {
    coverage = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    // A process killed while writing leaves a partial file
    console.log(`Removing unreadable coverage file ${name}: ${err.message}`);
    fs.rmSync(file);
    continue;
  }

  const result = (coverage.result || []).filter((script) => keep(script.url));
  if (!result.length) {
    fs.rmSync(file);
    continue;
  }

  const sourceMapCache = {};
  for (const [url, entry] of Object.entries(
    coverage["source-map-cache"] || {}
  )) {
    if (keep(url)) sourceMapCache[url] = entry;
  }

  const pruned = JSON.stringify({
    result,
    "source-map-cache": sourceMapCache,
  });
  fs.writeFileSync(file, pruned);
  after += pruned.length;
}

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1) + "MB";
console.log(`Pruned V8 coverage in ${dir} from ${mb(before)} to ${mb(after)}`);
