// The jobs the sandbox runs, and the nsjail command line for each. Pure: it
// starts nothing. The broker (./broker.js) runs as root and is the only caller.
// See app/sandbox/README.md for why each flag is what it is.

const fs = require("fs");
const path = require("path");

const MiB = 1024 * 1024;

// Encoded images pass through /tmp (app/sandbox/jobs/encode.js). A tmpfs counts
// toward the job's memory limit, so this is a ceiling, not a reservation.
const TMPFS_BYTES = 128 * MiB;

// Where the Dockerfile puts the nsjail binary, and the unit's cgroup subtree
// that the host binds in (proxy/deploy/common.sh)
const NSJAIL = "/usr/local/bin/nsjail";
const SU_EXEC = "/sbin/su-exec";
const CGROUP_MOUNT = "/sandbox-cgroup";
const POLICY = path.join(__dirname, "policy.kafel");
const NETWORK_POLICY = path.join(__dirname, "policy-browser.kafel");
const NETWORK_CONFIG = path.join(__dirname, "network.cfg");
const ENTER_NETWORK = path.join(__dirname, "enter-network.sh");

// The unit's browser cgroup, which the host binds in (proxy/deploy/common.sh)
const BROWSER_CGROUP = "/sandbox-browser-cgroup";
// The fetch-image and fetch jobs' cgroups, in the unit's subtree too, so they
// share that budget (its limit, not theirs, is the unit's worst case) with the
// image jobs. The broker makes them (./cgroup.js), with their jobs'
// cgroupLimits. Each job has its own, so one of each runs at once: a post
// build's image never waits behind a batch of fetches.
const FETCH_IMAGE_CGROUP = CGROUP_MOUNT + "/fetch-image";
const FETCH_CGROUP = CGROUP_MOUNT + "/fetch";

// pasta can't start from a root nsjail, so a jail with a network is started by
// its own uid, which is also the job's uid outside the namespace
const NETWORK_UID = 65001;

// The job code runs under node: /usr/src/app/app/sandbox/jobs/main.js <name>
const node = (name) => [
  "/usr/local/bin/node",
  "/usr/src/app/app/sandbox/jobs/main.js",
  name,
];

// The sharp jobs that decode a whole image (thumbnail, resize, to-png) share one
// limit: one of them at a time per unit, however they mix. One takes up to about
// 4 bytes a pixel of a 100 MP image (app/sandbox/jobs/encode.js), about 400 MB,
// so two large ones don't fit the unit's 512 MiB sandbox subtree. Neither is
// killed there: the kernel reclaims the jails' cached files until both reach
// their time limit (blue, 17 Dec 2026). Jobs wait their turn in the broker's
// queue, which answers busy after 32 and drops what has waited 60s.
const HEAVY_IMAGE = { group: "heavy-image", maxRunning: 1 };

// A job is a name from this table, never a path or a command from the client
const JOBS = {
  metadata: {
    command: node("metadata"),
    memoryBytes: 512 * MiB,
    timeSeconds: 30,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 1 * MiB,
  },
  // The build waits 20s for a post's thumbnail (app/build/thumbnail/create.js)
  // and then moves on, so a jail that runs longer makes nothing anyone uses.
  // The broker can't tell the client has gone (see the README's Protocol).
  thumbnail: {
    command: node("thumbnail"),
    ...HEAVY_IMAGE,
    memoryBytes: 512 * MiB,
    timeSeconds: 20,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 64 * MiB,
  },
  resize: {
    command: node("resize"),
    ...HEAVY_IMAGE,
    memoryBytes: 512 * MiB,
    timeSeconds: 60,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 64 * MiB,
  },
  "to-png": {
    command: node("to-png"),
    ...HEAVY_IMAGE,
    memoryBytes: 512 * MiB,
    timeSeconds: 60,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 64 * MiB,
  },
  // A template image setting: the decode check, the original and its
  // thumbnails (app/build/thumbnail/template-image.js)
  "template-image": {
    command: node("template-image"),
    memoryBytes: 512 * MiB,
    timeSeconds: 60,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 64 * MiB,
  },
  // A template's favicon set: one ICO and a few PNGs
  favicon: {
    command: node("favicon"),
    memoryBytes: 512 * MiB,
    timeSeconds: 60,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 8 * MiB,
  },
  // pandoc as a worker that converts one document after another (docx, odt,
  // rtf, org or markdown, with a bibliography and CSL): `pandoc lua` running
  // app/sandbox/jobs/pandoc-worker.lua, which answers as the in-process job
  // (app/sandbox/jobs/pandoc.js) does. The broker keeps a few of these jails
  // instead of starting one per document, which cost a jail, Node and
  // pandoc's start-up (~30 ms of it reading our markdown extensions) each
  // time. timeSeconds is a worker's whole life, which the broker ends sooner
  // (worker.maxAgeSeconds); one document has worker.requestSeconds, after which
  // the broker kills the worker. pandoc caps its own heap at 256M, so most
  // documents too large for the jail exit pandoc rather than the jail.
  pandoc: {
    command: [
      "/usr/local/bin/pandoc",
      "+RTS",
      "-M256M",
      "-RTS",
      "lua",
      "/usr/src/app/app/sandbox/jobs/pandoc-worker.lua",
    ],
    memoryBytes: 512 * MiB,
    timeSeconds: 600,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 64 * MiB,
    worker: {
      requestSeconds: 15,
      requests: 500,
      maxAgeSeconds: 300,
      idleSeconds: 60,
      maxIdle: 1,
      // A worker that took more than this (a big document) is retired rather
      // than kept, so an idle worker's heap stays small (~20-40 MiB)
      heavyInputBytes: 1 * MiB,
      heavyMs: 2000,
    },
  },
  // A zip archive, read into its files (app/sandbox/jobs/unzip.js): the
  // archive in memory, then every file. The output stops under the 64 MiB a
  // reply may hold (app/sandbox/index.js), with the file names. The input may
  // be larger: a docx or odt's images are read from it in batches
  // (build/converters/pandoc.js), and sync takes files up to 100 MiB. The
  // archive is held about twice, with a batch, well under the jail's memory.
  unzip: {
    command: node("unzip"),
    memoryBytes: 512 * MiB,
    timeSeconds: 30,
    maxInputBytes: 128 * MiB,
    maxOutputBytes: 60 * MiB,
  },
  // The central directory of a site export kept in the bucket (app/export,
  // app/sandbox/jobs/zip-index.js): the input is the archive's tail, up to
  // 32 MiB, held whole with yauzl's records of up to 200,000 entries; the
  // output is their names, offsets and sizes.
  "zip-index": {
    command: node("zip-index"),
    memoryBytes: 512 * MiB,
    timeSeconds: 30,
    maxInputBytes: 33 * MiB,
    maxOutputBytes: 40 * MiB,
  },
  // A batch of a site export's entries, inflated (app/sandbox/jobs/
  // zip-entries.js). stream: the broker passes the output on as it comes
  // instead of holding it to send at the end, and the job reads its input as
  // it comes, so the jail, the broker and the app each hold a chunk at a time
  // and the byte limits only bound a batch (app/export/restore/archive.js
  // sends at most 1 GiB of the archive in one). The time is that of a batch
  // whose files the app uploads to the bucket as they come.
  "zip-entries": {
    command: node("zip-entries"),
    memoryBytes: 256 * MiB,
    timeSeconds: 600,
    maxInputBytes: 2 * 1024 * MiB,
    maxOutputBytes: 64 * 1024 * MiB,
    stream: true,
  },
  // A post's HTML from a remote source, parsed by the importer's fixed
  // operations (app/sandbox/jobs/html.js): the URLs to download, a rewrite of
  // them, Markdown. No network. The job refuses HTML over 2 MiB or with more
  // than 30,000 tags (a tag costs the parser and the Markdown converter a few KB),
  // so the heap limit is a ceiling that nothing it accepts should reach: it makes
  // a runaway die with a clean out-of-memory exit before the cgroup kills the
  // jail. The cgroup's limit leaves room for Node and the modules (measured
  // peaks are in app/sandbox/README.md).
  "parse-html": {
    command: [
      "/usr/local/bin/node",
      "--max-old-space-size=256",
      "/usr/src/app/app/sandbox/jobs/main.js",
      "parse-html",
    ],
    memoryBytes: 384 * MiB,
    timeSeconds: 30,
    maxInputBytes: 8 * MiB,
    maxOutputBytes: 8 * MiB,
  },
  // Spawns perl, which runs exiftool, reading the image from stdin
  exif: {
    command: node("exif"),
    memoryBytes: 512 * MiB,
    timeSeconds: 30,
    maxInputBytes: 256 * MiB,
    maxOutputBytes: 1 * MiB,
  },
  // One Chromium per job, on the open internet behind the egress filter, in
  // the unit's browser cgroup: that cgroup's limits replace memoryBytes, and
  // one job at a time keeps a heavy page's memory to itself. A job with a
  // network runs in one of its cgroups, which holds one jail at a time.
  // A job is a batch of up to 8 pages taken one after the other in that one
  // Chromium (app/sandbox/jobs/screenshot.js). A page takes 26s at worst, so
  // the job starts no page after 40s and hands the rest back to be sent again,
  // so that a batch from another process can wait behind it within the
  // broker's 60s queue limit; 70s is that 40s plus a page started at the last
  // moment plus closing, the backstop and not the plan. Its replies are at most 56 MiB of PNGs.
  screenshot: {
    command: [
      "/usr/local/bin/node",
      "/usr/src/app/app/sandbox/jobs/main.js",
      "screenshot",
    ],
    network: true,
    cgroups: [BROWSER_CGROUP],
    timeSeconds: 70,
    maxInputBytes: 64 * 1024,
    maxOutputBytes: 60 * MiB,
  },
  // Fetches one image from a URL and re-encodes it (remote images in posts,
  // helper/transformer/download), behind the egress filter like the browser
  // job but with no browser, /proc or fonts. One at a time: posts' remote
  // images are background build work, and a slow server holding the rest up
  // for its time limit is acceptable. Its own short queue keeps a backlog of
  // them out of the broker's, which the dashboard's jobs use too: a fetch
  // over it is busy, and the post keeps its remote link.
  "fetch-image": {
    command: node("fetch-image"),
    network: true,
    cgroups: [FETCH_IMAGE_CGROUP],
    cgroupLimits: { memoryBytes: 256 * MiB, pids: 64 },
    maxQueued: 8,
    timeSeconds: 30,
    maxInputBytes: 64 * 1024,
    maxOutputBytes: 50 * MiB,
  },
  // A batch of up to 32 URLs fetched one after the other in one jail: an
  // import's images, audio and PDFs, domain and featured-site checks. The same
  // jail as fetch-image, in a cgroup of its own, so a big import never holds up
  // a post build's images. Its own queue keeps a big import from filling
  // fetch-image's, and the reverse. A batch is at most 60s,
  // its bodies together at most 50 MiB (app/sandbox/jobs/fetch.js).
  fetch: {
    command: node("fetch"),
    network: true,
    cgroups: [FETCH_CGROUP],
    cgroupLimits: { memoryBytes: 256 * MiB, pids: 64 },
    maxQueued: 16,
    timeSeconds: 75,
    maxInputBytes: 256 * 1024,
    maxOutputBytes: 52 * MiB,
  },
};

// Read-only binds, and nothing else. nsjail binds are recursive, so never bind
// /usr or /: /usr/src/app/data is the blog data mount. The jail has no /bin,
// so a #!/usr/bin/env script can't start: run the interpreter directly.
// The last one is the job code, read-only like the rest.
const BINDS = [
  "/lib",
  "/usr/lib",
  "/usr/bin",
  "/usr/share/perl5",
  "/usr/local/bin/node",
  "/usr/local/bin/pandoc",
  "/usr/src/app/node_modules",
  "/usr/src/app/app/sandbox",
];

// What every jail with a network adds. Never /etc/ssl: the unit's TLS private
// keys are mounted at /etc/ssl/private. The two /bin directories hold the shell,
// awk, sed, nft and setpriv that enter-network.sh runs.
const NETWORK_BINDS = [
  "/bin",
  "/sbin",
  "/usr/sbin",
  "/etc/resolv.conf",
  "/etc/passwd",
  "/etc/group",
  "/dev/null",
  "/dev/urandom",
  path.dirname(ENTER_NETWORK),
];

// What the browser job adds to those and BINDS. /proc is the container's,
// read-only, because Chromium won't start without one and a fresh one can't be
// mounted (see app/sandbox/README.md).
const BROWSER_BINDS = [
  "/proc",
  "/usr/share/fonts",
  "/usr/share/fontconfig",
  "/etc/fonts",
  "/etc/ssl/certs",
];

// What each job with a network adds to BINDS and NETWORK_BINDS, how many files
// it may hold open, and its environment
const NETWORK_JOBS = {
  screenshot: {
    binds: BROWSER_BINDS,
    // Chromium needs more of these than a converter does
    nofile: 1024,
    env: [
      "NODE_PATH=/usr/src/app/node_modules",
      "HOME=/tmp",
      "PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser",
    ],
  },
  "fetch-image": {
    binds: [],
    nofile: 256,
    env: ["NODE_PATH=/usr/src/app/node_modules"],
  },
  fetch: {
    binds: [],
    nofile: 256,
    env: ["NODE_PATH=/usr/src/app/node_modules"],
  },
};

function job(name) {
  if (
    typeof name !== "string" ||
    !Object.prototype.hasOwnProperty.call(JOBS, name)
  ) {
    throw new Error("unknown job");
  }
  return JOBS[name];
}

// nsjail's arguments (without the binary) for one job
function args(name) {
  const j = job(name);
  const flags = [
    "-Mo",
    "--really_quiet",
    "--disable_proc",
    "--hostname",
    "sandbox",
    "--cwd",
    "/",
    "-m",
    `none:/tmp:tmpfs:size=${TMPFS_BYTES}`,
    "--time_limit",
    String(j.timeSeconds),
    // uid 65000 inside and outside. Never --user: as root it leaves the job
    // mapped to root outside the namespace.
    "-u",
    "65000:65000:1",
    "-g",
    "65000:65000:1",
  ];
  for (const bind of BINDS) flags.push("-R", bind);
  flags.push(
    "--rlimit_as",
    "hard",
    "--rlimit_cpu",
    String(j.timeSeconds),
    "--rlimit_fsize",
    "256",
    "--rlimit_nofile",
    "64",
    "--rlimit_core",
    "0",
    "--use_cgroupv2",
    "--cgroupv2_mount",
    CGROUP_MOUNT,
    "--cgroup_mem_max",
    String(j.memoryBytes),
    "--cgroup_mem_swap_max",
    "0",
    "--cgroup_pids_max",
    "64",
    "--cgroup_cpu_ms_per_sec",
    "1000",
    "--seccomp_policy",
    POLICY,
    // nsjail passes no environment; this is the only variable the job gets
    "-E",
    "NODE_PATH=/usr/src/app/node_modules",
    "--"
  );
  return flags.concat(j.command);
}

// nsjail's arguments for a jail with a network. It differs from args() in three
// ways: the jail is started by NETWORK_UID, so nsjail can't make cgroups itself
// and the jail's memory and pids limits are its cgroup's; the job keeps its
// capabilities until enter-network.sh has loaded the filter and dropped them;
// and the seccomp policy allows the sockets it needs. opts: { config, binds,
// timeSeconds, nofile, env, command }.
function networkArgs({ config, binds, timeSeconds, nofile, env, command }) {
  const flags = [
    "--config",
    config,
    "-Mo",
    "--really_quiet",
    "--disable_proc",
    "--hostname",
    "sandbox",
    "--cwd",
    "/",
    "-m",
    `none:/tmp:tmpfs:size=${256 * MiB}`,
    "--time_limit",
    String(timeSeconds),
    "-u",
    `65000:${NETWORK_UID}:1`,
    "-g",
    `65000:${NETWORK_UID}:1`,
    "--keep_caps",
  ];
  for (const bind of binds) flags.push("-R", bind);
  flags.push(
    "--rlimit_as",
    "hard",
    "--rlimit_cpu",
    timeSeconds ? String(timeSeconds) : "inf",
    "--rlimit_fsize",
    "256",
    "--rlimit_nofile",
    String(nofile),
    "--rlimit_core",
    "0",
    "--seccomp_policy",
    NETWORK_POLICY,
    "-E",
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin"
  );
  for (const variable of env) flags.push("-E", variable);
  return flags.concat("--", "/bin/sh", ENTER_NETWORK, command);
}

// Under host-wide memory pressure the kernel kills the process with the highest
// score. A job fails closed and is cheap to lose, so it goes before the units'
// Node (node-b 900, app/index.js; node-a 0), level with Redis's BGSAVE child
// (1000, config/redis/redis.conf), which is larger and so still goes first. Raising it needs no privilege, the
// jail inherits it, and the job's uid can't lower it again.
const OOM_SCORE_ADJ = 1000;
const RAISE_OOM_SCORE = `echo ${OOM_SCORE_ADJ} > /proc/self/oom_score_adj`;

// Puts this shell in the job's cgroup, which only root can do, and becomes the
// jail's own uid. Everything in it comes from this file, none from the client.
const ENTER_CGROUP = 'echo $$ > "$1/cgroup.procs" && shift && exec "$@"';

// Starts a jail in a cgroup, as NETWORK_UID
function inCgroup(cgroup, args, { raiseOomScore }) {
  const script = raiseOomScore
    ? `${RAISE_OOM_SCORE} && ${ENTER_CGROUP}`
    : ENTER_CGROUP;
  return {
    file: "/bin/sh",
    args: [
      "-c",
      script,
      "sh",
      cgroup,
      SU_EXEC,
      `${NETWORK_UID}:${NETWORK_UID}`,
      NSJAIL,
    ].concat(args),
  };
}

// The screenshot job can't see its cgroup, so the broker passes it the limit
// (memory.max, in bytes, or "max" where it is unlimited or can't be read) for
// its per-page memory watchdog (app/sandbox/jobs/screenshot-memory.js), which
// gives up on a page at a share of it. The variable also tells the job it is in
// the jail: it never judges pages anywhere else. Only digits or "max" are passed.
function browserMemoryEnv(directory) {
  let limit = "max";
  try {
    const text = fs.readFileSync(directory + "/memory.max", "utf8").trim();
    if (/^\d{1,15}$/.test(text)) limit = text;
  } catch (e) {}
  return ["BLOT_BROWSER_MEMORY_MAX=" + limit];
}

// The program and arguments that start a job's jail; for a job with a
// network, in one of its cgroups, the first unless the broker picks another
function command(name, cgroup) {
  const j = job(name);
  if (!j.network) {
    return {
      file: "/bin/sh",
      args: ["-c", `${RAISE_OOM_SCORE} && exec "$@"`, "sh", NSJAIL].concat(
        args(name)
      ),
    };
  }
  const directory = cgroup || j.cgroups[0];
  if (!j.cgroups.includes(directory)) throw new Error("unknown cgroup");
  const extra = NETWORK_JOBS[name];
  const env =
    name === "screenshot"
      ? extra.env.concat(browserMemoryEnv(directory))
      : extra.env;
  return inCgroup(
    directory,
    networkArgs({
      config: NETWORK_CONFIG,
      binds: BINDS.concat(NETWORK_BINDS, extra.binds),
      timeSeconds: j.timeSeconds,
      nofile: extra.nofile,
      env,
      command: j.command,
    }),
    { raiseOomScore: true }
  );
}

module.exports = {
  JOBS,
  NSJAIL,
  CGROUP_MOUNT,
  BROWSER_CGROUP,
  FETCH_CGROUP,
  FETCH_IMAGE_CGROUP,
  OOM_SCORE_ADJ,
  job,
  args,
  command,
};
