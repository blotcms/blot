#!/usr/bin/env node
// Syncs the demo folders into the production demo blogs and uploads their
// download ZIPs, sending only the folders that changed (#2940). The folders
// are the blotcms/demo-folders repository, a submodule at
// app/templates/folders; their settings are app/templates/demo/config.js.
// The unit image carries neither the folders nor their ZIPs.
//
//   node scripts/deploy/demo-folders.js [<commit>]
//
// Run on the host by blot-deploy (config/host/scripts/blot-deploy.sh) before
// each deploy, with BLOT_DEMO_FOLDERS_LOCAL=1: it runs its commands there, and
// reads the commit from the host's clone of the repository
// (BLOT_DEMO_FOLDERS_GIT_DIR). Without it, from the maintainer's Mac, it runs
// them over ssh (BLOT_DEPLOY_TARGET, default blot) and reads this checkout.
// <commit> defaults to HEAD. Safe to re-run.
//
// 1. The demo-folders commit that <commit> pins is fetched, without blobs,
//    into a partial clone (BLOT_DEMO_FOLDERS_CLONE, or one in the OS tmp
//    directory). Each folder's git tree hash there and its config.js settings
//    at <commit> are compared with the marker, BLOT_DEMO_FOLDERS_MARKER on the
//    host (blot-deploy keeps it in /var/lib/blot-deploy; by default
//    ~/demo-folders.json, on the root volume: the app's tmp directory is on
//    the instance store, which a stop/start wipes, and prune-tmp empties it
//    daily). A lost marker only means every folder is synced once, which
//    writes nothing that matches.
// 2. The changed folders (checked out in the clone, which fetches their
//    blobs) go to the unit as a tar from git archive, and config.js after
//    them, into <tmp>/demo-folders/<commit>/ inside the unit: the app's tmp
//    directory is bind-mounted into every unit at the same path.
// 3. For each, one at a time, the unit runs app/templates/demo/index.js
//    (app/templates/folders/index.js in an image from before the move)
//    --from <dir> --only <name> --zip, which writes the changed files, runs
//    sync and Fix, and uploads the ZIP. The marker is updated after each
//    folder that succeeds, so a re-run after a failure redoes only the rest.
// 4. The directory is removed (prune-tmp clears one a killed run leaves).
//
// Node built-ins only: the host runs it with its own node and no npm install.
const { spawn, execFileSync } = require("child_process");
const { join } = require("path");
const crypto = require("crypto");
const os = require("os");
const fs = require("fs");
const vm = require("vm");
const { TMP_DIRECTORY } = require("./constants");

const ROOT = join(__dirname, "../..");
// The folders are a submodule (blotcms/demo-folders); this repository pins
// its commit at FOLDERS and keeps their settings in CONFIG
const FOLDERS = "app/templates/folders";
const CONFIG = "app/templates/demo/config.js";
const DEMO_REPO =
  process.env.BLOT_DEMO_FOLDERS_REPO ||
  "https://github.com/blotcms/demo-folders.git";
// A partial clone of it, reused between runs: trees only, plus the blobs of
// folders that were sent
const DEMO_CLONE =
  process.env.BLOT_DEMO_FOLDERS_CLONE || join(os.tmpdir(), "blot-demo-folders");
// The unit the sync runs in: BLOT_DEMO_FOLDERS_UNIT, or whichever of the two
// is running, blue first (pickUnit)
const UNITS = process.env.BLOT_DEMO_FOLDERS_UNIT
  ? [process.env.BLOT_DEMO_FOLDERS_UNIT]
  : ["blot-blue", "blot-green"];
let UNIT;
const MARKER =
  process.env.BLOT_DEMO_FOLDERS_MARKER || "$HOME/demo-folders.json";
if (!/^[A-Za-z0-9._/$-]+$/.test(MARKER)) {
  console.error(`Invalid BLOT_DEMO_FOLDERS_MARKER '${MARKER}'`);
  process.exit(1);
}

// On the host itself (blot-deploy), or over ssh
const LOCAL = process.env.BLOT_DEMO_FOLDERS_LOCAL === "1";
// The repository to read <commit> from: the host's clone, or this checkout
const GIT_DIR = process.env.BLOT_DEMO_FOLDERS_GIT_DIR;

const TARGET = process.env.BLOT_DEPLOY_TARGET || "blot";
if (!LOCAL && (!/^[A-Za-z0-9._@-]+$/.test(TARGET) || TARGET.startsWith("-"))) {
  console.error(
    `Invalid BLOT_DEPLOY_TARGET '${TARGET}': use an ssh alias or user@host`
  );
  process.exit(1);
}

function git(...args) {
  const where = GIT_DIR ? ["--git-dir", GIT_DIR] : ["-C", ROOT];
  return execFileSync("git", [...where, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

// Runs command on the host: here with BLOT_DEMO_FOLDERS_LOCAL, else over ssh.
// input is written to its stdin: a string, or a readable stream. Resolves to its stdout, rejects if it exits non-zero.
// stderr and, with inherit, stdout are shown as they arrive.
function ssh(command, { input, inherit } = {}) {
  return new Promise((resolve, reject) => {
    const [file, args] = LOCAL
      ? ["sh", ["-c", command]]
      : ["ssh", [TARGET, command]];
    const child = spawn(file, args, {
      stdio: ["pipe", inherit ? "inherit" : "pipe", "inherit"],
    });
    let stdout = "";

    if (child.stdout) child.stdout.on("data", (data) => (stdout += data));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(`${file} exited ${code}: ${command}`))
    );

    if (input && typeof input.pipe === "function") input.pipe(child.stdin);
    else child.stdin.end(input || "");
  });
}

// { name: hash } for the demo folders at commit, skipping names that start
// with - or . as the build does. The hash is the folder's git tree hash and a
// hash of its settings in config.js (title, template, menu, plugins), so a
// change to either syncs the folder again, and a change to one blog's
// settings syncs only that blog.
function folderHashes(commit, pin) {
  const settings = loadConfig(commit);
  const hashes = {};
  for (const line of demo("ls-tree", pin).split("\n")) {
    const match = /^\d+ tree ([0-9a-f]+)\t([^/]+)$/.exec(line);
    if (!match || /^[-.]/.test(match[2])) continue;
    const settingsHash = crypto
      .createHash("sha1")
      .update(JSON.stringify(settings[match[2]] || null))
      .digest("hex");
    hashes[match[2]] = match[1] + ":" + settingsHash;
  }
  return hashes;
}

// The demo-folders commit this repository pins at commit
function pinnedCommit(commit) {
  const match = /^160000 commit ([0-9a-f]+)\t/.exec(
    git("ls-tree", commit, FOLDERS)
  );
  if (!match) throw new Error(`${FOLDERS} isn't a submodule at ${commit}`);
  return match[1];
}

function demo(...args) {
  return execFileSync("git", ["-C", DEMO_CLONE, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

// Fetches pin into the partial clone, without blobs
function fetchPin(pin) {
  if (!fs.existsSync(join(DEMO_CLONE, ".git"))) {
    fs.mkdirSync(DEMO_CLONE, { recursive: true });
    demo("init", "-q");
    demo("remote", "add", "origin", DEMO_REPO);
    demo("config", "remote.origin.promisor", "true");
    demo("config", "remote.origin.partialclonefilter", "blob:none");
  }
  demo("fetch", "-q", "--filter=blob:none", "origin", pin);
}

// config.js at commit, evaluated like the module it is (it only assigns
// module.exports)
function loadConfig(commit) {
  const source = git("show", commit + ":" + CONFIG);
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports });
  return module.exports;
}

async function readMarker() {
  const text = await ssh(`cat ${MARKER} 2>/dev/null || true`);
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch (err) {
    console.log("Ignoring an unreadable marker:", err.message);
    return {};
  }
}

function writeMarker(marker) {
  return ssh(`cat > ${MARKER}.new && mv ${MARKER}.new ${MARKER}`, {
    input: JSON.stringify(marker, null, 2) + "\n",
  });
}

// Sends the folders at pin to dir in the unit, as git archive's tar of them,
// and config.js at commit next to them. Checking the folders out first
// fetches their blobs in one batch, where git archive would fetch them one
// by one.
async function send(commit, pin, names, dir) {
  demo("checkout", "-q", "--force", pin, "--", ...names);

  const archive = spawn(
    "git",
    ["-C", DEMO_CLONE, "archive", "--format=tar", pin, ...names],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  const archived = new Promise((resolve, reject) => {
    archive.on("error", reject);
    archive.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`git archive exited ${code}`))
    );
  });

  await Promise.all([
    ssh(
      `docker exec -i -u 1000 ${UNIT} sh -c 'rm -rf ${dir} && mkdir -p ${dir} && tar -x -C ${dir}'`,
      { input: archive.stdout }
    ),
    archived,
  ]);

  await ssh(`docker exec -i -u 1000 ${UNIT} sh -c 'cat > ${dir}/config.js'`, {
    input: git("show", commit + ":" + CONFIG) + "\n",
  });
}

async function main() {
  const commit = git(
    "rev-parse",
    "--verify",
    (process.argv[2] || "HEAD") + "^{commit}"
  );
  const pin = pinnedCommit(commit);
  fetchPin(pin);
  const hashes = folderHashes(commit, pin);
  const marker = await readMarker();
  const changed = Object.keys(hashes).filter(
    (name) => marker[name] !== hashes[name]
  );

  if (!changed.length) {
    console.log("Demo folders: none changed since the last sync");
    return;
  }

  // A unit may be down: the deploy that follows this step is what brings it
  // back, so don't stand in its way. The marker is untouched, so the next
  // deploy syncs these folders.
  const running = (await ssh(`docker ps --format '{{.Names}}'`)).split("\n");
  UNIT = UNITS.find((name) => running.includes(name));
  if (!UNIT) {
    console.log(
      `Demo folders: no running unit (${UNITS.join(", ")}), skipping:`,
      changed.join(", ")
    );
    return;
  }

  console.log("Demo folders to sync in " + UNIT + ":", changed.join(", "));

  const dir = `${TMP_DIRECTORY}/demo-folders/${commit}`;
  const failed = [];

  try {
    await send(commit, pin, changed, dir);

    for (const name of changed) {
      try {
        // BLOT_WORKER_SOCKET cleared: inheriting node-a's makes the script
        // a serving-only process, which may not take the folder lock the
        // sync needs (ESERVESONLY, helper/servesOnly)
        await ssh(
          `docker exec -u 1000 -e BLOT_WORKER_SOCKET= ${UNIT} sh -c 'script=app/templates/demo/index.js; [ -f $script ] || script=app/templates/folders/index.js; exec timeout 1800 node $script --from ${dir} --only ${name} --zip'`,
          { inherit: true }
        );
        marker[name] = hashes[name];
        await writeMarker(marker);
        console.log("Demo folder synced:", name);
      } catch (err) {
        console.error("Demo folder failed:", name, err.message);
        failed.push(name);
      }
    }
  } finally {
    await ssh(`docker exec -u 1000 ${UNIT} rm -rf ${dir}`).catch((err) =>
      console.error("Could not remove", dir, err.message)
    );
  }

  if (failed.length) {
    throw new Error("Demo folders failed: " + failed.join(", "));
  }
}

(async () => {
  try {
    await main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
})();
