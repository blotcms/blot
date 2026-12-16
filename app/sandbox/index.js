// Runs a job on untrusted bytes, in the sandbox when there is one:
//
//   const { meta, outputs } = await sandbox.run("metadata", {}, buffer);
//
// input is a Buffer or { path }, which is streamed from disk. With no
// config.sandbox.socket the job runs in-process, as in development and where
// there is no broker. With one, it fails closed: whatever goes wrong rejects
// with an Error whose code starts SANDBOX_, and the job is never run in-process.
// See ./README.md.

const fs = require("fs");
const net = require("net");
const { Readable } = require("stream");
const config = require("../config");
const alerts = require("./alerts");

const JOB = /^[a-z-]+$/;

// The longest job limit in proxy/unit/sandbox/jail.js (75s, the fetch job's
// batch; the screenshot job's is 70s) plus the time a request can be queued behind the broker's
// other jobs (a minute at most, MAX_QUEUED_MS in the broker) and some room. The
// client can't import the broker's table, so until the table is shared, one
// constant.
const TIMEOUT_MS = 150 * 1000;

// Upper bound on what any job may send back (the broker caps each job lower)
const MAX_REPLY_BYTES = 64 * 1024 * 1024;
const MAX_HEADER_BYTES = 4096;

// The errors the broker answers with
const BROKER_ERRORS = [
  "busy",
  "unknown-job",
  "input-too-large",
  "output-too-large",
  "failed",
  "killed",
  "timeout",
];

function sandboxError(code, message) {
  const err = new Error(message || code);
  err.code = "SANDBOX_" + code;
  return err;
}

async function inProcess(job, args, input) {
  if (!JOB.test(job)) throw new Error("unknown job");
  const buffer = Buffer.isBuffer(input)
    ? input
    : await fs.promises.readFile(input.path);
  return require("./jobs/" + job).run(args, buffer);
}

function readLine(buffer, max) {
  const end = buffer.indexOf(10);
  if (end === -1 || end > max) return null;
  return {
    line: buffer.subarray(0, end).toString(),
    rest: buffer.subarray(end + 1),
  };
}

function isLength(n, max) {
  return Number.isSafeInteger(n) && n >= 0 && n <= max;
}

// What the broker sent back, once the socket has closed: its JSON line, then
// the jail's stdout, which is the job's JSON line and the output bytes
function parseReply(reply) {
  const first = readLine(reply, MAX_HEADER_BYTES);
  if (!first) throw sandboxError("BAD_REPLY", "no reply line");

  let header;
  try {
    header = JSON.parse(first.line);
  } catch (e) {
    throw sandboxError("BAD_REPLY", "reply is not JSON");
  }
  if (!header || typeof header !== "object") throw sandboxError("BAD_REPLY");

  if (header.ok === false) {
    if (!BROKER_ERRORS.includes(header.error))
      throw sandboxError("BAD_REPLY", "unknown error");
    throw sandboxError(
      header.error.toUpperCase().replace(/-/g, "_"),
      "sandbox: " + header.error
    );
  }
  if (header.ok !== true || !isLength(header.length, MAX_REPLY_BYTES)) {
    throw sandboxError("BAD_REPLY", "invalid reply");
  }
  if (first.rest.length < header.length)
    throw sandboxError("TRUNCATED", "reply was cut short");
  if (first.rest.length > header.length)
    throw sandboxError("BAD_REPLY", "reply is longer than it says");

  const second = readLine(first.rest, MAX_REPLY_BYTES);
  if (!second) throw sandboxError("BAD_REPLY", "no job line");
  let result;
  try {
    result = JSON.parse(second.line);
  } catch (e) {
    throw sandboxError("BAD_REPLY", "job reply is not JSON");
  }
  if (
    !result ||
    typeof result !== "object" ||
    !Array.isArray(result.lengths) ||
    !result.lengths.every((n) => isLength(n, MAX_REPLY_BYTES)) ||
    result.lengths.reduce((a, b) => a + b, 0) !== second.rest.length
  ) {
    throw sandboxError("BAD_REPLY", "job reply lengths do not match");
  }

  let offset = 0;
  const outputs = result.lengths.map((n) => {
    const output = Buffer.from(second.rest.subarray(offset, offset + n));
    offset += n;
    return output;
  });
  return { meta: result.meta, outputs };
}

function viaBroker(socketPath, job, args, input) {
  return new Promise((resolve, reject) => {
    if (!JOB.test(job))
      return reject(sandboxError("UNKNOWN_JOB", "unknown job"));
    if (!Buffer.isBuffer(input) && !(input && typeof input.path === "string")) {
      return reject(
        sandboxError("INPUT", "input must be a Buffer or { path }")
      );
    }

    const chunks = [];
    let size = 0;
    let connectError = null;
    let done = false;
    let file = null;

    const socket = net.connect(socketPath);

    const finish = (err, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (file) file.destroy();
      err ? reject(err) : resolve(result);
    };

    const timer = setTimeout(
      () => finish(sandboxError("TIMEOUT", "sandbox did not answer in time")),
      TIMEOUT_MS
    );

    // The broker may answer (busy, too large) and close before it has read all
    // we send, so a write error is not yet a failure: the reply says which
    socket.on("error", (err) => {
      connectError = err;
    });
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES + MAX_HEADER_BYTES * 2) {
        return finish(sandboxError("BAD_REPLY", "reply is too long"));
      }
      chunks.push(chunk);
    });
    socket.on("close", () => {
      if (done) return;
      if (!size && connectError) {
        return finish(
          sandboxError(
            "UNAVAILABLE",
            "cannot reach the sandbox: " + connectError.code
          )
        );
      }
      try {
        finish(null, parseReply(Buffer.concat(chunks)));
      } catch (err) {
        finish(err);
      }
    });

    socket.write(
      JSON.stringify({ job }) + "\n" + JSON.stringify(args || {}) + "\n"
    );

    if (Buffer.isBuffer(input)) return socket.end(input);

    file = fs.createReadStream(input.path);
    file.on("error", (err) =>
      finish(sandboxError("INPUT", "cannot read input: " + err.code))
    );
    file.pipe(socket);
  });
}

// How long a stream job may go without sending anything before the client
// gives up: longer than the broker's queue, and than any pause between two of
// its chunks
const STREAM_IDLE_MS = 150 * 1000;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

// A stream job in-process: the job's own stream(args, input)
function streamInProcess(job, args, input) {
  if (!JOB.test(job)) throw sandboxError("UNKNOWN_JOB", "unknown job");
  return Readable.from(require("./jobs/" + job).stream(args, input));
}

// A stream job through the broker. Resolves to the Readable of its output,
// once the broker has started the jail; the Readable errors with a
// SANDBOX_ error if the job fails partway.
function streamViaBroker(socketPath, job, args, input) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const output = new Readable({
      read() {
        socket.resume();
      },
      destroy(err, callback) {
        socket.destroy();
        // A reader that stops early stops the input too
        if (!succeeded) abandonInput();
        callback(err);
      },
    });

    // A Readable piped into a socket that is destroyed is only unpiped and
    // paused, which would leave its file or download open
    function abandonInput() {
      if (
        input &&
        !Buffer.isBuffer(input) &&
        typeof input.destroy === "function"
      )
        input.destroy();
    }

    // The output may fail before its reader has started (a whole reply can
    // arrive in one chunk): the reader still gets the error, from the
    // stream's errored state, but there must be a listener meanwhile
    output.on("error", () => {});

    let buffered = Buffer.alloc(0);
    let started = false;
    let refused = false;
    // The broker's result line said the job succeeded: the reply is whole,
    // however much of it the reader has still to read
    let succeeded = false;
    let frame = null;
    let ended = false;
    let connectError = null;
    let timer = null;

    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => fail(sandboxError("TIMEOUT", "sandbox did not answer in time")),
        STREAM_IDLE_MS
      );
    };

    // Before the stream has started, stream() reports the rejection; after,
    // the failure is reported here, once
    let reported = false;

    function fail(err) {
      clearTimeout(timer);
      abandonInput();
      if (!started) {
        started = true;
        refused = true;
        socket.destroy();
        return reject(err);
      }
      if (!reported) {
        reported = true;
        alerts.jobFailed(job, err);
      }
      output.destroy(err);
    }

    // What came: the first line, then frames, then the result line
    function parse() {
      for (;;) {
        if (!started || frame === null) {
          const end = buffered.indexOf(10);
          if (end === -1) {
            if (buffered.length > MAX_HEADER_BYTES)
              return fail(sandboxError("BAD_REPLY", "reply line too long"));
            return;
          }
          const text = buffered.subarray(0, end).toString();
          buffered = buffered.subarray(end + 1);

          if (!started) {
            let header;
            try {
              header = JSON.parse(text);
            } catch (e) {
              return fail(sandboxError("BAD_REPLY", "reply is not JSON"));
            }
            if (header && header.ok === false) {
              if (!BROKER_ERRORS.includes(header.error))
                return fail(sandboxError("BAD_REPLY", "unknown error"));
              return fail(
                sandboxError(
                  header.error.toUpperCase().replace(/-/g, "_"),
                  "sandbox: " + header.error
                )
              );
            }
            if (!header || header.ok !== true || header.stream !== true)
              return fail(sandboxError("BAD_REPLY", "not a stream"));
            started = true;
            resolve(output);
            continue;
          }

          if (ended) {
            // The result line, after the frame of length 0
            let result;
            try {
              result = JSON.parse(text);
            } catch (e) {
              return fail(sandboxError("BAD_REPLY", "result is not JSON"));
            }
            clearTimeout(timer);
            if (result && result.ok === true) {
              succeeded = true;
              return output.push(null);
            }
            const code =
              result && BROKER_ERRORS.includes(result.error)
                ? result.error.toUpperCase().replace(/-/g, "_")
                : "BAD_REPLY";
            return fail(sandboxError(code, "sandbox: " + code));
          }

          if (!/^\d{1,9}$/.test(text) || Number(text) > MAX_FRAME_BYTES)
            return fail(sandboxError("BAD_REPLY", "bad frame"));
          frame = Number(text);
          if (frame === 0) {
            ended = true;
            frame = null;
          }
          continue;
        }

        if (buffered.length < frame) return;

        const chunk = buffered.subarray(0, frame);
        buffered = buffered.subarray(frame);
        frame = null;
        if (!output.push(chunk)) socket.pause();
      }
    }

    socket.on("error", (err) => {
      connectError = err;
    });
    socket.on("data", (chunk) => {
      idle();
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      parse();
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (refused) return;
      if (!started)
        return fail(
          connectError
            ? sandboxError(
                "UNAVAILABLE",
                "cannot reach the sandbox: " + connectError.code
              )
            : sandboxError("BAD_REPLY", "no reply")
        );
      if (!succeeded && !output.destroyed)
        fail(sandboxError("TRUNCATED", "reply was cut short"));
    });

    idle();
    socket.write(
      JSON.stringify({ job }) + "\n" + JSON.stringify(args || {}) + "\n"
    );

    if (Buffer.isBuffer(input)) return socket.end(input);

    input.on("error", (err) =>
      fail(sandboxError("INPUT", "cannot read input: " + (err.code || err)))
    );
    input.pipe(socket);
  });
}

// Runs a stream job (one marked stream: true in proxy/unit/sandbox/jail.js):
// input is a Buffer or a Readable, which is passed on as it is read. Resolves
// to a Readable of the job's output, which ends when the job has succeeded
// and errors (code SANDBOX_...) if it fails, even partway.
async function stream(job, args, input) {
  const socketPath = config.sandbox.socket;

  if (!socketPath) {
    const source = Buffer.isBuffer(input) ? Readable.from([input]) : input;
    return streamInProcess(job, args, source);
  }

  try {
    return await streamViaBroker(socketPath, job, args, input);
  } catch (err) {
    alerts.jobFailed(job, err);
    throw err;
  }
}

// The jobs that need the jail's network (see proxy/unit/sandbox/jail.js)
const NETWORK_JOBS = ["fetch", "fetch-image", "screenshot"];

async function run(job, args, input) {
  // scripts/prod/run-script.js sets BLOT_SCRIPT_RUNNER in its own container,
  // which has no broker. The other jobs run in-process there, but these would
  // fail closed or degrade, so the script stops at the first one
  if (process.env.BLOT_SCRIPT_RUNNER && NETWORK_JOBS.includes(job)) {
    throw sandboxError(
      "UNAVAILABLE",
      `the script runner has no sandbox for the ${job} job: run the script inside a unit with docker exec, or in smaller runs`
    );
  }
  const socketPath = config.sandbox.socket;
  if (!socketPath) return inProcess(job, args, input);
  try {
    return await viaBroker(socketPath, job, args, input);
  } catch (err) {
    alerts.jobFailed(job, err);
    throw err;
  }
}

module.exports = { run, stream };
