const database = require("../database");
const getAccessToken = require("./getAccessToken");
const fetch = require("./fetch");
const throttle = require("./throttle");
const { GRAPH } = require("./constants");

const MAX_ATTEMPTS = 5;
const MAX_WAIT_MS = 60 * 1000;
// An API call that takes longer than this is abandoned and retried
const API_TIMEOUT_MS = 2 * 60 * 1000;
// An upload or download that moves no bytes for this long is abandoned
const STALL_TIMEOUT_MS = 2 * 60 * 1000;

const { Readable, Transform } = require("stream");

function timeoutError(ms) {
  const err = new Error("Graph request timed out after " + ms + " ms");
  err.name = "TimeoutError";
  err.code = "ETIMEDOUT";
  return err;
}

function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(list);

  const controller = new AbortController();
  for (const s of list) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    s.addEventListener("abort", () => controller.abort(s.reason), {
      once: true,
    });
  }
  return controller.signal;
}

// Passes a stream's bytes through, calling activity() on each chunk
function watch(stream, activity) {
  const out = new Transform({
    transform(chunk, encoding, done) {
      activity();
      done(null, chunk);
    },
  });
  stream.on("error", (err) => out.destroy(err));
  out.on("close", () => {
    if (!stream.destroyed && typeof stream.destroy === "function") {
      stream.destroy();
    }
  });
  stream.pipe(out);
  return out;
}

function abortError(signal) {
  if (signal && signal.reason) return signal.reason;
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isAbort(err, signal) {
  return (
    (signal && signal.aborted) ||
    (!!err && (err.name === "AbortError" || err.code === "ECANCELED"))
  );
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError(signal));

    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Seconds from Retry-After, or null
function retryAfterSeconds(res) {
  const value = parseFloat(res.headers.get("retry-after"));
  return isFinite(value) && value >= 0 ? value : null;
}

// Thrown without sending while the account is paused for longer than a
// request may wait
function pausedError(ms) {
  const err = new Error("Graph requests paused for throttling");
  err.status = 429;
  err.code = "throttledByBlot";
  err.retryAfter = Math.ceil(ms / 1000);
  return err;
}

function backoffMs(attempt) {
  return Math.min(MAX_WAIT_MS, 500 * 2 ** (attempt - 1));
}

async function toError(res, method) {
  let body = null;

  try {
    body = JSON.parse(await res.text());
  } catch (e) {
    // Not JSON
  }

  const detail = (body && body.error) || {};
  const err = new Error(
    "Graph " +
      method +
      " " +
      res.status +
      (detail.code ? " " + detail.code : "")
  );

  err.status = res.status;
  err.code = detail.code || "";
  err.graphMessage = detail.message || "";

  const retryAfter = retryAfterSeconds(res);
  if (retryAfter !== null) err.retryAfter = retryAfter;
  if (res.status === 410) err.location = res.headers.get("location") || "";

  return err;
}

// A response body as a Node stream: fetch gives a web stream, or null for an
// empty body
function nodeBody(res) {
  if (!res.body) return Readable.from([]);
  if (typeof res.body.pipe === "function") return res.body;
  return Readable.fromWeb(res.body);
}

function isStream(body) {
  return !!body && typeof body.pipe === "function";
}

function absolute(path, query) {
  let url = /^https?:\/\//i.test(path)
    ? path
    : GRAPH + (path.startsWith("/") ? "" : "/") + path;

  if (query && Object.keys(query).length) {
    url +=
      (url.includes("?") ? "&" : "?") + new URLSearchParams(query).toString();
  }

  return url;
}

async function Graph(blogID, { signal } = {}) {
  const account = await database.get(blogID);

  if (!account) {
    const err = new Error("No OneDrive account");
    err.code = "ONEDRIVE_NO_ACCOUNT";
    throw err;
  }

  // Fail early if the account can't get a token
  await getAccessToken(blogID, { signal });

  // Sends one request, with retries. Resolves to a response that is ok or a
  // redirect (redirects aren't followed); throws an error for the rest.
  // With { stall }, the request is abandoned after STALL_TIMEOUT_MS without
  // bytes moving (a streamed upload) instead of API_TIMEOUT_MS in total; the
  // response carries res.stall = { activity, done } for the caller to keep
  // the timer going while it reads the body. With { retry: false } (the
  // poller) it sends once, and throws at once while the account is paused.
  async function send(method, url, options = {}) {
    const { headers = {}, auth = true, stall = false, retry = true } = options;
    const { body } = options;

    // A stream can't be sent twice
    const attempts = isStream(body) || !retry ? 1 : MAX_ATTEMPTS;
    let refreshed = false;

    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) throw abortError(signal);

      // Graph asked for this account's requests to be held back (in any
      // process): wait, or give up if that is longer than a request waits
      const paused = await throttle.pausedFor(account.account_id);
      if (paused > 0) {
        if (!retry || paused > MAX_WAIT_MS) throw pausedError(paused);
        await sleep(paused, signal);
      }

      // Called each attempt: returns the cached token, or refreshes it when it
      // is close to expiring, so a long transfer never sends a stale one
      const token = auth ? await getAccessToken(blogID, { signal }) : null;

      const ms = stall ? STALL_TIMEOUT_MS : API_TIMEOUT_MS;
      const controller = new AbortController();
      let timedOut = false;
      let timer;
      const activity = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort(timeoutError(ms));
        }, ms);
      };
      const done = () => clearTimeout(timer);
      activity();

      const init = { method, headers: { ...headers }, redirect: "manual" };
      if (auth) init.headers.Authorization = "Bearer " + token;
      if (body !== undefined) {
        init.body = stall && isStream(body) ? watch(body, activity) : body;
      }
      init.signal = anySignal([signal, controller.signal]);

      let res;

      try {
        res = await fetch(url, init);
      } catch (err) {
        done();
        // The caller's own abort is never retried
        if (signal && signal.aborted) throw err;
        if (timedOut) {
          if (attempt >= attempts) throw timeoutError(ms);
        } else {
          if (isAbort(err, signal)) throw err;
          if (attempt >= attempts) throw err;
        }
        await sleep(backoffMs(attempt), signal);
        continue;
      }

      // The timer keeps running while the body is read, so a body that
      // stalls times out too: res.finish() stops it once the body is in
      if (stall && res.ok) {
        res.stall = { activity, done };
      }
      res.finish = done;

      if (res.ok || (res.status >= 300 && res.status < 400)) return res;

      if (res.status === 401 && auth && !refreshed && !isStream(body)) {
        refreshed = true;
        await res.text().catch(() => {});
        done();
        await getAccessToken(blogID, { signal, force: true });
        continue;
      }

      let err;
      try {
        err = await toError(res, method);
      } finally {
        done();
      }
      if (throttle.isThrottle(err)) {
        // Holds back every request for the account, here and elsewhere,
        // until Retry-After has passed. The next attempt waits for it at the
        // top of the loop; a longer wait is left to the caller's next run.
        const pause = await throttle.record(account.account_id, err);
        if (attempt >= attempts || pause > MAX_WAIT_MS) throw err;
        continue;
      }

      // A migrated account's 503 doesn't go away when retried
      const transient = res.status >= 500 && !throttle.isContentMigrated(err);

      if (!transient || attempt >= attempts) throw err;

      await sleep(backoffMs(attempt), signal);
    }
  }

  async function request(method, path, options = {}) {
    const { body, headers = {}, query, retry = true } = options;
    const init = { headers: { ...headers }, retry };

    if (body !== undefined && body !== null) {
      const raw = Buffer.isBuffer(body) || typeof body === "string";
      init.body = raw ? body : JSON.stringify(body);
      if (!raw && !init.headers["Content-Type"]) {
        init.headers["Content-Type"] = "application/json";
      }
    }

    const res = await send(method, absolute(path, query), init);

    try {
      if (res.status === 204) return null;
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } finally {
      res.finish();
    }
  }

  // A readable stream of the file's bytes. Graph answers 302 with a short-lived
  // URL that carries its own authorisation: follow it without ours.
  async function download(itemID) {
    let res = await send(
      "GET",
      absolute("/me/drive/items/" + encodeURIComponent(itemID) + "/content")
    );

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      res.finish();
      if (!location) throw new Error("Graph download had no location");
      res = await send("GET", location, { auth: false, stall: true });
    }

    if (!res.stall) return nodeBody(res);

    // The timer keeps running while the caller reads: it stops when the
    // bytes stop
    const { activity, done } = res.stall;
    const out = watch(nodeBody(res), activity);
    out.on("close", done);
    return out;
  }

  // Simple PUT: creates the folders on the way and replaces a file there
  async function upload(parentID, relativePath, body, size) {
    const encoded = String(relativePath)
      .split("/")
      .filter((segment) => segment !== "")
      .map(encodeURIComponent)
      .join("/");

    const url =
      absolute(
        "/me/drive/items/" +
          encodeURIComponent(parentID) +
          ":/" +
          encoded +
          ":/content"
      ) + "?@microsoft.graph.conflictBehavior=replace";

    const headers = { "Content-Type": "application/octet-stream" };
    if (size !== undefined && size !== null)
      headers["Content-Length"] = String(size);

    const res = await send("PUT", url, { headers, body, stall: true });
    try {
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } finally {
      res.finish();
    }
  }

  async function remove(itemID) {
    try {
      const res = await send(
        "DELETE",
        absolute("/me/drive/items/" + encodeURIComponent(itemID))
      );
      await res.text().catch(() => {});
      res.finish();
    } catch (err) {
      if (err && err.status === 404) return;
      throw err;
    }
  }

  return { request, download, upload, delete: remove, account };
}

module.exports = Graph;
