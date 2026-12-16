const fetch = require("node-fetch");
const clfdate = require("../../../helper/clfdate");

// Every HTTP request the GitHub client makes goes through here: GitHub's REST
// API, and the OAuth token endpoint on github.com (tokens.js).
//
// - JSON in and out, with the headers GitHub asks for.
// - 5xx answers and network errors are retried with backoff (settings.delays).
// - Rate limits (403 or 429 with retry-after, or x-ratelimit-remaining: 0 and
//   x-ratelimit-reset) are waited out when the wait is short, and thrown as
//   GITHUB_RATE_LIMITED otherwise.
// - Errors carry status, a code (CODES below) and GitHub's own message.
// - An aborted signal stops both the request and any wait between attempts.
//
// Uses node-fetch rather than Node's global fetch so that nock can stand in
// for GitHub in the specs: nock 13 can't intercept the global fetch.
//
// Tokens go in the Authorization header only, which is never logged.

const API = "https://api.github.com";

// Only these origins are ever sent a token, so a Link header or a caller's
// mistake can't send one elsewhere
const ORIGINS = [API, "https://github.com"];

const CODES = {
  401: "GITHUB_UNAUTHORIZED",
  403: "GITHUB_FORBIDDEN",
  404: "GITHUB_NOT_FOUND",
  409: "GITHUB_CONFLICT",
  422: "GITHUB_UNPROCESSABLE",
  RATE_LIMITED: "GITHUB_RATE_LIMITED",
  UNAVAILABLE: "GITHUB_UNAVAILABLE",
  EMPTY_REPOSITORY: "GITHUB_EMPTY_REPOSITORY",
  OTHER: "GITHUB_ERROR",
};

// Exported so specs can shorten the waits
const settings = {
  // The wait before each retry in ms: four attempts in all
  delays: [500, 1500, 4000],
  // A rate limit that lifts within this many ms is waited out
  maxRateLimitWait: 60 * 1000,
};

// Resolves to the parsed body: JSON, or a Buffer with { buffer: true }
async function request(method, path, options = {}) {
  return (await send(method, path, options)).data;
}

// Resolves to { status, headers, data }
async function send(method, path, options = {}) {
  const { token, body, query, signal, accept, buffer } = options;
  const url = buildUrl(path, query);
  const headers = {
    Accept: accept || "application/vnd.github+json",
    "User-Agent": "Blot",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (token) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);

    let res;

    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throwIfAborted(signal);
      if (err.name === "AbortError") throw err;
      if (attempt < settings.delays.length) {
        retrying(method, path, "network error " + err.code, attempt);
        await sleep(settings.delays[attempt], signal);
        continue;
      }
      throw networkError(method, path, err);
    }

    if (res.ok) {
      const data =
        res.status === 204
          ? null
          : buffer
            ? await res.buffer()
            : await parse(await res.text());
      return { status: res.status, headers: res.headers, data };
    }

    const json = await parse(await res.text().catch(() => ""));
    const wait = rateLimitWait(res, json);

    if (wait !== null) {
      if (
        wait <= settings.maxRateLimitWait &&
        attempt < settings.delays.length
      ) {
        retrying(method, path, "rate limited", attempt, wait);
        await sleep(wait, signal);
        continue;
      }
      throw responseError(method, path, res, json, CODES.RATE_LIMITED, wait);
    }

    if (res.status >= 500 && attempt < settings.delays.length) {
      retrying(method, path, "status " + res.status, attempt);
      await sleep(settings.delays[attempt], signal);
      continue;
    }

    throw responseError(method, path, res, json);
  }
}

// Follows Link: rel="next" from path, resolving to every page's items in one
// array. pick(data) returns a page's items, for endpoints that wrap them in
// an object (e.g. { total_count, repositories: [...] }).
async function paginate(path, options = {}, pick = (data) => data) {
  const items = [];
  let next = path;
  let query = Object.assign({ per_page: 100 }, options.query);

  while (next) {
    const page = await send("GET", next, Object.assign({}, options, { query }));
    items.push(...(pick(page.data) || []));
    next = nextLink(page.headers.get("link"));
    // The next link carries the query itself
    query = undefined;
  }

  return items;
}

function nextLink(header) {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

function buildUrl(path, query) {
  const url = new URL(/^https:\/\//.test(path) ? path : API + path);

  if (!ORIGINS.includes(url.origin)) {
    throw new Error("Refusing to send a GitHub request to " + url.origin);
  }

  for (const key in query || {}) {
    if (query[key] === undefined || query[key] === null) continue;
    url.searchParams.set(key, String(query[key]));
  }

  return url.toString();
}

// How many ms to wait for a rate limit to lift, or null if res isn't one.
// GitHub's guidance: honour retry-after; else, with no requests remaining,
// wait until x-ratelimit-reset; else (a secondary limit) wait a minute.
function rateLimitWait(res, json) {
  if (res.status !== 403 && res.status !== 429) return null;

  const retryAfter = Number(res.headers.get("retry-after"));
  if (retryAfter > 0) return retryAfter * 1000;

  const remaining = res.headers.get("x-ratelimit-remaining");
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (remaining === "0" && reset > 0) {
    return Math.max(0, reset * 1000 - Date.now()) + 1000;
  }

  const message = (json && json.message) || "";
  if (res.status === 429 || /rate limit/i.test(message)) return 60 * 1000;

  return null;
}

async function parse(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return { message: text.slice(0, 200) };
  }
}

function responseError(method, path, res, json, code, wait) {
  const message = (json && json.message) || res.statusText || "";
  let resolved = code || CODES[res.status] || CODES.OTHER;

  // An empty repository has no commits, trees or blobs yet: GitHub answers
  // the Git Database API with 409 "Git Repository is empty."
  if (res.status === 409 && /repository is empty/i.test(message)) {
    resolved = CODES.EMPTY_REPOSITORY;
  }
  if (res.status >= 500) resolved = CODES.UNAVAILABLE;

  const err = new Error(
    "GitHub " +
      method +
      " " +
      safePath(path) +
      ": " +
      res.status +
      " " +
      message
  );
  err.status = res.status;
  err.code = resolved;
  err.githubMessage = message;
  if (json && json.errors) err.errors = json.errors;
  if (json && json.documentation_url) {
    err.documentation_url = json.documentation_url;
  }
  if (wait !== undefined) err.retryAfter = wait;
  return err;
}

function networkError(method, path, cause) {
  const err = new Error(
    "GitHub " + method + " " + safePath(path) + ": " + cause.message
  );
  err.code = CODES.UNAVAILABLE;
  err.cause = cause;
  return err;
}

// Paths never hold tokens, but drop any query string all the same
function safePath(path) {
  return String(path).split("?")[0];
}

function retrying(method, path, why, attempt, wait) {
  console.log(
    clfdate(),
    "GitHub: retrying",
    method,
    safePath(path),
    "after",
    why,
    "attempt",
    attempt + 1,
    "wait",
    wait === undefined ? settings.delays[attempt] : wait,
    "ms"
  );
}

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const err = new Error("The GitHub request was aborted");
  err.name = "AbortError";
  throw err;
}

function sleep(ms, signal) {
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(done, ms);

    function done() {
      if (signal) signal.removeEventListener("abort", aborted);
      resolve();
    }

    function aborted() {
      clearTimeout(timer);
      try {
        throwIfAborted(signal);
      } catch (e) {
        reject(e);
      }
    }

    if (signal) signal.addEventListener("abort", aborted, { once: true });
  });
}

module.exports = request;
module.exports.request = request;
module.exports.send = send;
module.exports.paginate = paginate;
module.exports.settings = settings;
module.exports.CODES = CODES;
module.exports.API = API;
