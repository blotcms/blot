const config = require("../../../config");
const appJWT = require("./jwt");
const { request } = require("./request");

// The two kinds of token the client uses.
//
// Installation tokens act as the App on the repositories one installation
// lets it see: every sync and every commit Blot makes uses one. They last an
// hour, are minted from the App's JWT whenever needed and are never stored:
// each process keeps the ones it minted in memory until five minutes before
// they expire. forget() drops one, e.g. once the installation is removed.
//
// User tokens come from the OAuth sign-in and only list a person's
// installations and repositories while they set a site up. exchangeCode()
// turns the sign-in's code into one; refreshUserToken() renews it. GitHub
// reports OAuth failures as a 200 with an error field, which become errors
// with the code GITHUB_OAUTH_<ERROR> (e.g. GITHUB_OAUTH_BAD_VERIFICATION_CODE).

const OAUTH_URL = "https://github.com/login/oauth/access_token";

// A cached token is used until this long before it expires
const MARGIN = 5 * 60 * 1000;

// installation ID -> { token, expires_at }
const cache = new Map();

// installation ID -> the promise of a mint in progress, so concurrent callers
// share one request
const minting = new Map();

async function installationToken(installationId, { signal } = {}) {
  const id = String(installationId);
  const cached = cache.get(id);

  if (cached && cached.expires_at - MARGIN > Date.now()) return cached.token;

  // Not cut short by one caller's signal, since others may be waiting on it
  if (!minting.has(id)) {
    minting.set(
      id,
      mint(id).finally(() => minting.delete(id))
    );
  }

  return untilAborted(minting.get(id), signal);
}

// Resolves as promise does, or rejects once signal aborts
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise(function (resolve, reject) {
    function aborted() {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error("The GitHub request was aborted"), {
              name: "AbortError",
            });
      reject(reason);
    }
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(resolve, reject).finally(function () {
      signal.removeEventListener("abort", aborted);
    });
  });
}

async function mint(id) {
  const data = await request(
    "POST",
    "/app/installations/" + encodeURIComponent(id) + "/access_tokens",
    { token: appJWT() }
  );

  const expires_at = Date.parse(data.expires_at) || Date.now() + 60 * 60 * 1000;
  cache.set(id, { token: data.token, expires_at });
  return data.token;
}

function forget(installationId) {
  cache.delete(String(installationId));
}

// Resolves to { access_token, refresh_token, expires_at,
// refresh_token_expires_at }, the times as ms epochs (0 when the token
// doesn't expire)
async function exchangeCode(code, redirectUri, { signal } = {}) {
  const body = {
    client_id: config.github.client_id,
    client_secret: config.github.client_secret,
    code,
  };
  if (redirectUri) body.redirect_uri = redirectUri;
  return oauth(body, signal);
}

async function refreshUserToken(refreshToken, { signal } = {}) {
  return oauth(
    {
      client_id: config.github.client_id,
      client_secret: config.github.client_secret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    signal
  );
}

async function oauth(body, signal) {
  const now = Date.now();
  const data = await request("POST", OAUTH_URL, {
    body,
    signal,
    accept: "application/json",
  });

  if (!data || data.error || !data.access_token) {
    const name = (data && data.error) || "no_token";
    const err = new Error(
      "GitHub sign-in: " + ((data && data.error_description) || name)
    );
    err.code = "GITHUB_OAUTH_" + String(name).toUpperCase();
    err.githubMessage = (data && data.error_description) || "";
    throw err;
  }

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || "",
    expires_at: data.expires_in ? now + data.expires_in * 1000 : 0,
    refresh_token_expires_at: data.refresh_token_expires_in
      ? now + data.refresh_token_expires_in * 1000
      : 0,
  };
}

module.exports = {
  installationToken,
  forget,
  exchangeCode,
  refreshUserToken,
  // Exposed for specs
  _cache: cache,
  _reset: function () {
    cache.clear();
    minting.clear();
  },
};
