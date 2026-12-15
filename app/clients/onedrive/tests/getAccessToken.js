const database = require("../database");
const getAccessToken = require("../util/getAccessToken");
const fetch = require("../util/fetch");

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe("onedrive getAccessToken", function () {
  global.test.blog();

  let original, calls;

  beforeEach(async function () {
    original = fetch.impl;
    calls = [];
    await database.set(this.blog.id, {
      account_id: "token-" + this.blog.id,
      refresh_token: "old-refresh",
      access_token: "old-access",
      access_token_expires: Date.now() + 3600 * 1000,
    });
  });

  afterEach(async function () {
    fetch.impl = original;
    await database.drop(this.blog.id);
  });

  it("returns the stored token while it has more than 5 minutes left", async function () {
    fetch.impl = async () => {
      throw new Error("should not be called");
    };
    expect(await getAccessToken(this.blog.id)).toBe("old-access");
  });

  it("refreshes near expiry and keeps the rotated refresh token", async function () {
    await database.set(this.blog.id, {
      access_token_expires: Date.now() + 60 * 1000,
    });

    fetch.impl = async (url, options) => {
      calls.push({ url, body: String(options.body) });
      return response(200, {
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
      });
    };

    expect(await getAccessToken(this.blog.id)).toBe("new-access");
    expect(calls.length).toBe(1);
    expect(calls[0].url).toMatch(/\/token$/);
    expect(calls[0].body).toContain("grant_type=refresh_token");
    expect(calls[0].body).toContain("refresh_token=old-refresh");

    const account = await database.get(this.blog.id);
    expect(account.access_token).toBe("new-access");
    expect(account.refresh_token).toBe("new-refresh");
    expect(account.access_token_expires).toBeGreaterThan(
      Date.now() + 3000 * 1000
    );

    // Now fresh: no second request
    expect(await getAccessToken(this.blog.id)).toBe("new-access");
    expect(calls.length).toBe(1);
  });

  it("refreshes when forced", async function () {
    fetch.impl = async () =>
      response(200, { access_token: "forced", expires_in: 3600 });

    expect(await getAccessToken(this.blog.id, { force: true })).toBe("forced");
    // No new refresh token came back: the old one stays
    expect((await database.get(this.blog.id)).refresh_token).toBe(
      "old-refresh"
    );
  });

  it("persists a rejected refresh as error_code 401 and throws 401", async function () {
    fetch.impl = async () =>
      response(400, { error: "invalid_grant", error_description: "expired" });

    let error;
    try {
      await getAccessToken(this.blog.id, { force: true });
    } catch (e) {
      error = e;
    }

    expect(error.status).toBe(401);
    expect(error.code).toBe("invalid_grant");

    const account = await database.get(this.blog.id);
    expect(account.error_code).toBe(401);
    expect(account.error_source).toBe("auth");
    expect(account.refresh_token).toBe("old-refresh");
  });

  it("does not persist a transient refresh failure", async function () {
    fetch.impl = async () =>
      response(503, { error: "temporarily_unavailable" });

    let error;
    try {
      await getAccessToken(this.blog.id, { force: true });
    } catch (e) {
      error = e;
    }

    expect(error.status).toBe(503);
    expect((await database.get(this.blog.id)).error_code).toBe(0);
  });
});
