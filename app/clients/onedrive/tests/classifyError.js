const health = require("../../health");
const {
  SOURCES,
  classify,
  isRetryable,
  issueFromAccount,
} = require("../util/classifyError");

function err(status, code) {
  const e = new Error("x");
  e.status = status;
  if (code) e.code = code;
  return e;
}

describe("onedrive classifyError", function () {
  it("treats 401, InvalidAuthenticationToken and invalid_grant as sign-in", function () {
    for (const e of [
      err(401),
      err(401, "InvalidAuthenticationToken"),
      err(400, "invalid_grant"),
    ]) {
      const result = classify(e, SOURCES.APPLY);
      expect(result.persist).toBe(true);
      expect(result.healthCode).toBe(health.CODES.REAUTH_REQUIRED);
      expect(result.status).toBe(401);
      expect(result.source).toBe(SOURCES.AUTH);
    }
  });

  it("treats 507 and quota codes as a full OneDrive", function () {
    for (const e of [
      err(507),
      err(403, "quotaLimitReached"),
      err(400, "insufficientStorage"),
    ]) {
      const result = classify(e, SOURCES.APPLY);
      expect(result.healthCode).toBe(health.CODES.QUOTA_EXCEEDED);
      expect(result.status).toBe(507);
      expect(result.source).toBe(SOURCES.APPLY);
    }
  });

  it("treats a missing folder as SOURCE_MISSING only for delta", function () {
    expect(classify(err(404), SOURCES.DELTA).healthCode).toBe(
      health.CODES.SOURCE_MISSING
    );
    expect(classify(err(404, "itemNotFound"), SOURCES.DELTA).persist).toBe(
      true
    );
    expect(classify(err(404, "itemNotFound"), SOURCES.APPLY).persist).toBe(
      false
    );
  });

  it("does not persist transient or cancelled errors", function () {
    expect(classify(err(429), SOURCES.DELTA).persist).toBe(false);
    expect(classify(err(503), SOURCES.DELTA).persist).toBe(false);
    expect(classify(new Error("socket"), SOURCES.DELTA).persist).toBe(false);
    const aborted = new Error("x");
    aborted.name = "AbortError";
    expect(classify(aborted, SOURCES.DELTA).persist).toBe(false);
  });

  it("knows what is worth retrying", function () {
    expect(isRetryable(err(429))).toBe(true);
    expect(isRetryable(err(503))).toBe(true);
    expect(isRetryable(new Error("socket hang up"))).toBe(true);
    expect(isRetryable(err(400, "invalidRequest"))).toBe(false);
    expect(isRetryable(err(404))).toBe(false);
    expect(isRetryable(err(401))).toBe(false);
    expect(isRetryable(err(507))).toBe(false);
    const aborted = new Error("x");
    aborted.code = "ECANCELED";
    expect(isRetryable(aborted)).toBe(false);
  });

  it("sorts the errors Node's fetch throws as node-fetch's were", function () {
    // The signal aborted without a reason
    const aborted = new DOMException(
      "This operation was aborted",
      "AbortError"
    );
    expect(classify(aborted, SOURCES.DELTA).persist).toBe(false);
    expect(isRetryable(aborted)).toBe(false);

    // A network failure, with the code util/fetch copies from its cause
    const network = new TypeError("fetch failed");
    network.cause = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    });
    network.code = "ECONNRESET";
    expect(classify(network, SOURCES.DELTA).persist).toBe(false);
    expect(isRetryable(network)).toBe(true);

    // graph.js's own timeout, which a stalled body now errors with
    const timeout = new Error("Graph request timed out");
    timeout.name = "TimeoutError";
    timeout.code = "ETIMEDOUT";
    expect(classify(timeout, SOURCES.APPLY).persist).toBe(false);
    expect(isRetryable(timeout)).toBe(true);
  });

  it("maps an account row to a health issue", function () {
    expect(issueFromAccount(null)).toBe(null);
    expect(issueFromAccount({ error_code: 0 })).toBe(null);
    expect(issueFromAccount({ error_code: 500 })).toBe(null);
    expect(issueFromAccount({ error_code: 401, error_since: 5 })).toEqual({
      code: health.CODES.REAUTH_REQUIRED,
      since: 5,
    });
    expect(issueFromAccount({ error_code: 404 })).toEqual({
      code: health.CODES.SOURCE_MISSING,
    });
    expect(issueFromAccount({ error_code: 507 }).code).toBe(
      health.CODES.QUOTA_EXCEEDED
    );
  });
});
