// Account passwords are bcrypt hashes made with bcryptjs, which is plain
// JavaScript: a compare at cost 10 takes about 70 ms of CPU. Run on the main
// thread, every attempt on the log-in form stalled node-a, and a botnet's
// flood of attempts (19 Dec 2026) kept its event loop so busy that health
// checks timed out and the unit was restarted. So the hashing runs in one
// worker thread per process instead. One worker caps the CPU any number of
// attempts can take at one core, and requests and health checks carry on
// meanwhile; attempts beyond that wait their turn in the queue.

const path = require("path");
const { Worker } = require("worker_threads");

const WORKER = path.join(__dirname, "worker.js");

let worker = null;
let nextId = 0;
const pending = new Map();

function failAll(err) {
  for (const { reject } of pending.values()) reject(err);
  pending.clear();
}

function getWorker() {
  if (worker) return worker;

  const w = new Worker(WORKER);

  w.on("message", ({ id, result, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (error) job.reject(new Error(error));
    else job.resolve(result);
    if (!pending.size) w.unref();
  });

  w.on("error", (err) => {
    if (worker === w) worker = null;
    failAll(err);
  });

  w.on("exit", (code) => {
    if (worker === w) worker = null;
    failAll(new Error("bcrypt worker exited with code " + code));
  });

  // Let scripts exit while no hashing is in progress
  w.unref();

  worker = w;
  return w;
}

function run(op, args) {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    const id = nextId++;
    pending.set(id, { resolve, reject });
    w.ref();
    w.postMessage({ id, op, args });
  });
}

module.exports = {
  compare: (password, hash) => run("compare", [password, hash]),
  hash: (password, rounds) => run("hash", [password, rounds]),
};
