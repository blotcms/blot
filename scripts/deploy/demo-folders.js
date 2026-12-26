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
// each deploy, as root, reading <commit> from the host's clone of the
// repository (BLOT_DEMO_FOLDERS_GIT_DIR; this checkout without it). <commit>
// defaults to HEAD. Safe to re-run.
//
// Nothing here goes through a shell, and nothing from the repository is
// evaluated on the host: every command is an argument list, folder names must
// be plain words, and config.js is evaluated inside the running unit, as uid
// 1000, which prints the settings as JSON.
//
// 1. The demo-folders commit that <commit> pins is fetched, without blobs,
//    into a partial clone (BLOT_DEMO_FOLDERS_CLONE, or one in the OS tmp
//    directory). Each folder's git tree hash there and its config.js settings
//    at <commit> are compared with the marker, BLOT_DEMO_FOLDERS_MARKER
//    (blot-deploy keeps it in /var/lib/blot-deploy, on the root volume: the
//    app's tmp directory is on the instance store, which a stop/start wipes,
//    and prune-tmp empties it daily). A lost marker only means every folder
//    is synced once, which writes nothing that matches.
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
// is running, blue first
const UNITS = process.env.BLOT_DEMO_FOLDERS_UNIT
  ? [process.env.BLOT_DEMO_FOLDERS_UNIT]
  : ["blot-blue", "blot-green"];
let UNIT;
const MARKER =
  process.env.BLOT_DEMO_FOLDERS_MARKER ||
  join(os.homedir(), "demo-folders.json");
// The repository to read <commit> from: the host's clone, or this checkout
const GIT_DIR = process.env.BLOT_DEMO_FOLDERS_GIT_DIR;
// A folder name goes into paths and arguments: plain words only
const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

// Evaluates config.js (on stdin) in the unit and prints module.exports as
// JSON. It only assigns module.exports.
const EVALUATE_CONFIG = `
let source = "";
process.stdin.on("data", (d) => (source += d)).on("end", () => {
  const module = { exports: {} };
  new Function("module", "exports", source)(module, module.exports);
  process.stdout.write(JSON.stringify(module.exports));
});`;

function git(...args) {
  const where = GIT_DIR ? ["--git-dir", GIT_DIR] : ["-C", ROOT];
  return execFileSync("git", [...where, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function demo(...args) {
  return execFileSync("git", ["-C", DEMO_CLONE, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

// Runs docker with args, no shell. input is written to its stdin: a string, or
// a readable stream. Resolves to its stdout, rejects if it exits non-zero.
// stderr and, with inherit, stdout are shown as they arrive.
function docker(args, { input, inherit } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      stdio: ["pipe", inherit ? "inherit" : "pipe", "inherit"],
    });
    let stdout = "";

    if (child.stdout) child.stdout.on("data", (data) => (stdout += data));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(
            new Error(`docker ${args.slice(0, 5).join(" ")} exited ${code}`)
          )
    );

    if (input && typeof input.pipe === "function") input.pipe(child.stdin);
    else child.stdin.end(input || "");
  });
}

// docker exec in the unit as uid 1000, with a script for sh whose arguments
// are passed as $1..., never pasted into it
function inUnit(script, args = [], options = {}) {
  return docker(
    ["exec", "-i", "-u", "1000", UNIT, "sh", "-c", script, "sh", ...args],
    options
  );
}

// { name: tree hash } for the demo folders at pin, skipping names that start
// with - or . as the build does, and any name that isn't a plain word
function folderTrees(pin) {
  const trees = {};
  for (const line of demo("ls-tree", pin).split("\n")) {
    const match = /^\d+ tree ([0-9a-f]+)\t([^/]+)$/.exec(line);
    if (!match || /^[-.]/.test(match[2])) continue;
    if (!NAME.test(match[2])) {
      console.log(
        "Demo folders: skipping a folder whose name isn't a plain word:",
        JSON.stringify(match[2])
      );
      continue;
    }
    trees[match[2]] = match[1];
  }
  return trees;
}

// { name: hash }: the folder's git tree hash and a hash of its settings in
// config.js (title, template, menu, plugins), so a change to either syncs the
// folder again, and a change to one blog's settings syncs only that blog.
function folderHashes(trees, settings) {
  const hashes = {};
  for (const [name, tree] of Object.entries(trees)) {
    const settingsHash = crypto
      .createHash("sha1")
      .update(JSON.stringify(settings[name] || null))
      .digest("hex");
    hashes[name] = tree + ":" + settingsHash;
  }
  return hashes;
}

// The demo-folders commit this repository pins at commit
function pinnedCommit(commit) {
  const match = /^160000 commit ([0-9a-f]{40})\t/.exec(
    git("ls-tree", commit, FOLDERS)
  );
  if (!match) throw new Error(`${FOLDERS} isn't a submodule at ${commit}`);
  return match[1];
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

// config.js at commit, evaluated in the unit
async function loadConfig(source) {
  const out = await docker(
    ["exec", "-i", "-u", "1000", UNIT, "node", "-e", EVALUATE_CONFIG],
    { input: source }
  );
  return JSON.parse(out);
}

function readMarker() {
  try {
    return JSON.parse(fs.readFileSync(MARKER, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT")
      console.log("Ignoring an unreadable marker:", err.message);
    return {};
  }
}

function writeMarker(marker) {
  fs.writeFileSync(MARKER + ".new", JSON.stringify(marker, null, 2) + "\n");
  fs.renameSync(MARKER + ".new", MARKER);
}

// Sends the folders at pin to dir in the unit, as git archive's tar of them,
// and config.js next to them. Checking the folders out first fetches their
// blobs in one batch, where git archive would fetch them one by one.
async function send(pin, names, dir, config) {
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
    inUnit('rm -rf "$1" && mkdir -p "$1" && tar -x -C "$1"', [dir], {
      input: archive.stdout,
    }),
    archived,
  ]);

  await inUnit('cat > "$1/config.js"', [dir], { input: config + "\n" });
}

async function main() {
  const commit = git(
    "rev-parse",
    "--verify",
    "--end-of-options",
    (process.argv[2] || "HEAD") + "^{commit}"
  );
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Bad commit ${commit}`);
  const pin = pinnedCommit(commit);
  fetchPin(pin);
  const trees = folderTrees(pin);
  const marker = readMarker();

  // A unit may be down: the deploy that follows this step is what brings it
  // back, so don't stand in its way. The marker is untouched, so the next
  // deploy syncs the folders.
  const running = (await docker(["ps", "--format", "{{.Names}}"])).split("\n");
  UNIT = UNITS.find((name) => running.includes(name));
  if (!UNIT) {
    console.log(
      `Demo folders: no running unit (${UNITS.join(", ")}), skipping`
    );
    return;
  }

  const config = git("show", commit + ":" + CONFIG);
  const hashes = folderHashes(trees, await loadConfig(config));
  const changed = Object.keys(hashes).filter(
    (name) => marker[name] !== hashes[name]
  );

  if (!changed.length) {
    console.log("Demo folders: none changed since the last sync");
    return;
  }

  console.log("Demo folders to sync in " + UNIT + ":", changed.join(", "));

  const dir = `${TMP_DIRECTORY}/demo-folders/${commit}`;
  const failed = [];

  try {
    await send(pin, changed, dir, config);

    for (const name of changed) {
      try {
        // BLOT_WORKER_SOCKET cleared: inheriting node-a's makes the script
        // a serving-only process, which may not take the folder lock the
        // sync needs (ESERVESONLY, helper/servesOnly)
        await docker(
          [
            "exec",
            "-u",
            "1000",
            "-e",
            "BLOT_WORKER_SOCKET=",
            UNIT,
            "sh",
            "-c",
            'script=app/templates/demo/index.js; [ -f "$script" ] || script=app/templates/folders/index.js; exec timeout 1800 node "$script" "$@"',
            "sh",
            "--from",
            dir,
            "--only",
            name,
            "--zip",
          ],
          { inherit: true }
        );
        marker[name] = hashes[name];
        writeMarker(marker);
        console.log("Demo folder synced:", name);
      } catch (err) {
        console.error("Demo folder failed:", name, err.message);
        failed.push(name);
      }
    }
  } finally {
    await docker(["exec", "-u", "1000", UNIT, "rm", "-rf", dir]).catch((err) =>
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
