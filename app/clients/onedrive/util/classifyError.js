// Turns a Graph or OAuth error plus the step it came from into a health
// decision. Only conditions the person must act on are persisted:
//
//   401 / InvalidAuthenticationToken / invalid_grant -> REAUTH_REQUIRED
//   404 / itemNotFound from the delta step            -> SOURCE_MISSING
//   507 / quotaLimitReached / insufficientStorage     -> QUOTA_EXCEEDED
//
// A 404 from the apply step is one item that vanished, not the site's folder.
// Transient failures (429, 5xx, network) stay in the sync status log and are
// retried.

const health = require("clients/health");

const SOURCES = {
  AUTH: "auth",
  DELTA: "delta",
  APPLY: "apply",
};

const AUTH_CODES = {
  invalid_grant: true,
  InvalidAuthenticationToken: true,
};

const QUOTA_CODES = {
  quotaLimitReached: true,
  insufficientStorage: true,
};

function statusOf(err) {
  if (!err) return 0;
  if (typeof err.status === "number" && err.status > 0) return err.status;
  if (typeof err.statusCode === "number" && err.statusCode > 0) {
    return err.statusCode;
  }
  return 0;
}

function codeOf(err) {
  return err && typeof err.code === "string" ? err.code : "";
}

function classify(err, source) {
  source = source || "";
  const status = statusOf(err);
  const code = codeOf(err);
  const result = { persist: false, healthCode: null, status, source };

  if (!err || err.code === "ECANCELED" || err.name === "AbortError") {
    return result;
  }

  if (status === 401 || AUTH_CODES[code]) {
    result.persist = true;
    result.healthCode = health.CODES.REAUTH_REQUIRED;
    // A refresh failure arrives as 400 invalid_grant: store it as 401
    result.status = 401;
    // It can surface from any step, so always store it as auth
    result.source = SOURCES.AUTH;
  } else if (status === 507 || QUOTA_CODES[code]) {
    result.persist = true;
    result.healthCode = health.CODES.QUOTA_EXCEEDED;
    result.status = 507;
  } else if (
    (status === 404 || code === "itemNotFound") &&
    source === SOURCES.DELTA
  ) {
    result.persist = true;
    result.healthCode = health.CODES.SOURCE_MISSING;
    result.status = 404;
  }

  return result;
}

function isRetryable(err) {
  if (!err) return true;
  if (err.code === "ENAMETOOLONG") return false;
  // Stopped by a disconnect
  if (err.code === "ECANCELED" || err.name === "AbortError") return false;
  if (classify(err).healthCode) return false;

  const status = statusOf(err);
  // Other client errors (a refused name, a missing item) won't change
  if (status >= 400 && status < 500) {
    return status === 408 || status === 423 || status === 429;
  }
  return true;
}

// Map a stored account row to a health issue, or null
function issueFromAccount(account) {
  if (!account || !account.error_code) return null;

  let code = null;

  if (account.error_code === 401 || account.error_source === SOURCES.AUTH) {
    code = health.CODES.REAUTH_REQUIRED;
  } else if (account.error_code === 404) {
    code = health.CODES.SOURCE_MISSING;
  } else if (account.error_code === 507) {
    code = health.CODES.QUOTA_EXCEEDED;
  }

  if (!code) return null;

  const issue = { code };
  if (typeof account.error_since === "number" && account.error_since > 0) {
    issue.since = account.error_since;
  }
  return issue;
}

// A pass that only downloads proves sign-in and the folder are fine, but not
// that there is room for uploads, so it must not clear a quota error.
function keepsErrorAfterDownload(account) {
  const issue = issueFromAccount(account);
  return !!(issue && issue.code === health.CODES.QUOTA_EXCEEDED);
}

function flagsFromAccount(account) {
  const issue = issueFromAccount(account);
  return {
    revoked: !!(issue && issue.code === health.CODES.REAUTH_REQUIRED),
    folder_missing: !!(issue && issue.code === health.CODES.SOURCE_MISSING),
    quota_exceeded: !!(issue && issue.code === health.CODES.QUOTA_EXCEEDED),
  };
}

module.exports = {
  SOURCES,
  classify,
  isRetryable,
  issueFromAccount,
  flagsFromAccount,
  keepsErrorAfterDownload,
};
