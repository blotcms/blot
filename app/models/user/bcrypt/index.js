// Account passwords are bcrypt hashes made with bcryptjs, which is plain
// JavaScript: a compare at cost 10 takes about 70 ms of CPU. Run on the main
// thread, every attempt on the log-in form stalled node-a, and a botnet's
// flood of attempts (19 Dec 2026) kept its event loop so busy that health
// checks timed out and the unit was restarted. So the hashing runs in one
// worker thread per process instead. One worker caps the CPU any number of
// attempts can take at one core, and requests and health checks carry on
// meanwhile; concurrent attempts share that core and each takes longer.

const path = require("path");
const { Worker } = require("worker_threads");

const WORKER = path.join(__dirname, "worker.js");

let current = null;
let nextId = 0;

function start() {
  const w = new Worker(WORKER, {
    // bcrypt needs almost no heap; keep the worker from growing to the
    // process-wide --max-old-space-size
    resourceLimits: { maxOldGenerationSizeMb: 16 },
  });

  // Each worker keeps its own jobs, so a dead worker's exit can never
  // reject jobs already sent to its replacement
  const jobs = new Map();

  const stop = (err) => {
    if (current && current.w === w) current = null;
    for (const { reject } of jobs.values()) reject(err);
    jobs.clear();
  };

  w.on("message", ({ id, result, error }) => {
    const job = jobs.get(id);
    jobs.delete(id);
    if (!jobs.size) w.unref();
    if (!job) return;
    if (error) job.reject(new Error(error));
    else job.resolve(result);
  });

  w.on("error", stop);
  w.on("exit", (code) =>
    stop(new Error("bcrypt worker exited with code " + code))
  );

  // Let scripts exit while no hashing is in progress
  w.unref();

  current = { w, jobs };
  return current;
}

function run(op, args) {
  return new Promise((resolve, reject) => {
    const { w, jobs } = current || start();
    const id = nextId++;
    jobs.set(id, { resolve, reject });
    w.ref();
    w.postMessage({ id, op, args });
  });
}

module.exports = {
  compare: (password, hash) => run("compare", [password, hash]),
  hash: (password, rounds) => run("hash", [password, rounds]),
};
