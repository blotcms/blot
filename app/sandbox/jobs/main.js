// Runs inside the jail (nsjail, as uid 65000): proxy/unit/sandbox/jail.js starts
//
//   node main.js <job>
//
// stdin is one line of JSON arguments and then the input bytes; stdout is one
// line of JSON, {"meta": ..., "lengths": [...]}, and then the output bytes. A
// stream job (STREAMS) is given the input as a stream and writes its output as
// it goes, in its own format.
// The job itself, ./<job>.js, exports run(args, input) and is shared with the
// in-process path (../index.js). Bare requires such as "sharp" resolve through
// the NODE_PATH the jail is given.

const JOB = /^[a-z-]+$/;
const JOBS = [
  "metadata",
  "thumbnail",
  "resize",
  "to-png",
  "exif",
  "screenshot",
  "template-image",
  "favicon",
  "unzip",
  "fetch-image",
  "fetch",
  "parse-html",
  "zip-index",
  "zip-entries",
];

// Jobs whose input and output are streams (stream(args, input) yields the
// output), for archives too big to hold: see proxy/unit/sandbox/jail.js
const STREAMS = ["zip-entries"];

// The jobs that don't use sharp. pandoc isn't here: its jail runs
// pandoc-worker.lua, not this file (proxy/unit/sandbox/jail.js).
const WITHOUT_SHARP = [
  "exif",
  "unzip",
  "parse-html",
  "zip-index",
  "zip-entries",
];

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks)));
    process.stdin.on("error", reject);
  });
}

// The arguments line, then the rest of stdin as a stream
async function streamJob(name) {
  const iterator = process.stdin[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  let end = -1;

  while (end === -1) {
    const next = await iterator.next();
    if (next.done) throw new Error("no arguments line");
    buffered = Buffer.concat([buffered, next.value]);
    end = buffered.indexOf(10);
    // A zip-entries batch: up to 1,000 names of up to 4 KiB, with their numbers
    if (end === -1 && buffered.length > 8 * 1024 * 1024)
      throw new Error("arguments line too long");
  }

  const args = JSON.parse(buffered.subarray(0, end).toString());
  const rest = buffered.subarray(end + 1);
  const input = (async function* () {
    if (rest.length) yield rest;
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      yield next.value;
    }
  })();

  // Each chunk waits for stdout to take it, so the jail holds a chunk at a time
  for await (const chunk of require("./" + name).stream(args, input)) {
    await new Promise((resolve, reject) =>
      process.stdout.write(chunk, (err) => (err ? reject(err) : resolve()))
    );
  }
}

async function main() {
  const name = process.argv[2];
  if (!JOB.test(name || "") || !JOBS.includes(name))
    throw new Error("unknown job");

  // Here, not in the jobs: this is process-wide, and in-process that would be
  // every other use of sharp in the app. One thread per jail keeps a jail's CPU
  // and memory to what the broker's slots assume.
  if (!WITHOUT_SHARP.includes(name)) require("sharp").concurrency(1);

  if (STREAMS.includes(name)) return streamJob(name);

  const stdin = await readStdin();
  const end = stdin.indexOf(10);
  if (end === -1) throw new Error("no arguments line");

  const args = JSON.parse(stdin.subarray(0, end).toString());
  const input = stdin.subarray(end + 1);
  const { meta, outputs } = await require("./" + name).run(args, input);

  // Written one by one, not joined: the outputs of a batch of fetches can be
  // tens of MiB, and a copy of them would double what the jail holds
  const header = JSON.stringify({
    meta,
    lengths: outputs.map((o) => o.length),
  });
  for (const chunk of [Buffer.from(header + "\n")].concat(outputs)) {
    await new Promise((resolve, reject) =>
      process.stdout.write(chunk, (err) => (err ? reject(err) : resolve()))
    );
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`${err.message}\n`.slice(0, 200));
    process.exit(1);
  }
);
