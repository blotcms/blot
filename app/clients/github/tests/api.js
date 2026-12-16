describe("github api", function () {
  const crypto = require("crypto");
  const nock = require("nock");
  const config = require("config");
  const appJWT = require("clients/github/api/jwt");
  const request = require("clients/github/api/request");
  const tokens = require("clients/github/api/tokens");
  const api = require("clients/github/api");

  const API = "https://api.github.com";

  // A throwaway key for the App
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  let originalConfig, originalSettings;

  beforeEach(function () {
    originalConfig = Object.assign({}, config.github);
    originalSettings = Object.assign({}, request.settings);

    Object.assign(config.github, {
      app_id: "12345",
      app_slug: "blot-spec",
      client_id: "Iv1.spec",
      client_secret: "client-secret",
      private_key: privateKey,
      webhook_secret: "webhook-secret",
    });

    request.settings.delays = [1, 1, 1];
    tokens._reset();
    nock.disableNetConnect();
    spyOn(console, "log");
  });

  afterEach(function () {
    Object.assign(config.github, originalConfig);
    Object.assign(request.settings, originalSettings);
    tokens._reset();
    nock.cleanAll();
    nock.enableNetConnect();
  });

  function decode(part) {
    return JSON.parse(Buffer.from(part, "base64url").toString());
  }

  function verifyJWT(jwt) {
    const [header, payload, signature] = jwt.split(".");
    return crypto
      .createVerify("RSA-SHA256")
      .update(header + "." + payload)
      .verify(publicKey, signature, "base64url");
  }

  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    throw new Error("Expected a rejection");
  }

  describe("jwt", function () {
    it("is signed with the App's key", function () {
      expect(verifyJWT(appJWT())).toBe(true);
    });

    it("carries the App ID and a short life", function () {
      const now = Date.UTC(2026, 11, 15, 12, 0, 0);
      const [header, payload] = appJWT(now).split(".");
      const seconds = now / 1000;

      expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
      expect(decode(payload)).toEqual({
        iat: seconds - 60,
        exp: seconds + 9 * 60,
        iss: 12345,
      });
    });

    it("fails without a key", function () {
      config.github.private_key = "";
      expect(() => appJWT()).toThrow();
    });
  });

  describe("request", function () {
    it("sends GitHub's headers and the token", async function () {
      nock(API)
        .matchHeader("authorization", "Bearer ghs_token")
        .matchHeader("x-github-api-version", "2022-11-28")
        .matchHeader("user-agent", "Blot")
        .matchHeader("accept", "application/vnd.github+json")
        .get("/user")
        .reply(200, { id: 1, login: "octocat" });

      expect(await api.getAuthenticatedUser("ghs_token")).toEqual({
        id: 1,
        login: "octocat",
      });
    });

    it("retries a 502, then succeeds", async function () {
      nock(API)
        .get("/repositories/7")
        .reply(502, "Bad gateway")
        .get("/repositories/7")
        .reply(200, { id: 7 });

      expect(await api.getRepositoryById("t", 7)).toEqual({ id: 7 });
      expect(nock.isDone()).toBe(true);
    });

    it("retries a network error, then succeeds", async function () {
      nock(API)
        .get("/repositories/7")
        .replyWithError({ code: "ECONNRESET", message: "socket hang up" })
        .get("/repositories/7")
        .reply(200, { id: 7 });

      expect(await api.getRepositoryById("t", 7)).toEqual({ id: 7 });
    });

    it("gives up on a 5xx after a few attempts", async function () {
      nock(API).get("/repositories/7").times(4).reply(503, {
        message: "Unavailable",
      });

      const err = await rejection(api.getRepositoryById("t", 7));
      expect(err.code).toBe("GITHUB_UNAVAILABLE");
      expect(err.status).toBe(503);
      expect(nock.isDone()).toBe(true);
    });

    it("waits out a short rate limit", async function () {
      nock(API)
        .get("/repositories/7")
        .reply(429, { message: "Slow down" }, { "Retry-After": "1" })
        .get("/repositories/7")
        .reply(200, { id: 7 });

      const started = Date.now();
      expect(await api.getRepositoryById("t", 7)).toEqual({ id: 7 });
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    });

    it("throws a long rate limit without waiting", async function () {
      const reset = Math.floor(Date.now() / 1000) + 3600;
      nock(API)
        .get("/repositories/7")
        .reply(
          403,
          { message: "API rate limit exceeded" },
          {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(reset),
          }
        );

      const started = Date.now();
      const err = await rejection(api.getRepositoryById("t", 7));
      expect(Date.now() - started).toBeLessThan(1000);
      expect(err.code).toBe("GITHUB_RATE_LIMITED");
      expect(err.status).toBe(403);
      expect(err.retryAfter).toBeGreaterThan(60 * 1000);
    });

    it("gives each failure a code and GitHub's message", async function () {
      const cases = [
        [401, "Bad credentials", "GITHUB_UNAUTHORIZED"],
        [403, "Resource not accessible by integration", "GITHUB_FORBIDDEN"],
        [404, "Not Found", "GITHUB_NOT_FOUND"],
        [409, "Conflict", "GITHUB_CONFLICT"],
        [409, "Git Repository is empty.", "GITHUB_EMPTY_REPOSITORY"],
        [422, "Update is not a fast forward", "GITHUB_UNPROCESSABLE"],
      ];

      for (const [status, message, code] of cases) {
        nock(API).get("/repositories/7").reply(status, { message });
        const err = await rejection(api.getRepositoryById("t", 7));
        expect(err.status).toBe(status);
        expect(err.code).toBe(code);
        expect(err.githubMessage).toBe(message);
        expect(err.message).toContain(message);
        expect(err.message).not.toContain("Bearer");
      }
    });

    it("stops waiting when the signal aborts", async function () {
      request.settings.delays = [10000];
      nock(API).get("/repositories/7").reply(502);

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);

      const started = Date.now();
      const err = await rejection(
        api.getRepositoryById("t", 7, { signal: controller.signal })
      );
      expect(Date.now() - started).toBeLessThan(2000);
      expect(err.name).toBe("AbortError");
    });

    it("sends nothing once the signal has aborted", async function () {
      const controller = new AbortController();
      const reason = Object.assign(new Error("Stopped"), { code: "ECANCELED" });
      controller.abort(reason);

      const err = await rejection(
        api.getRepositoryById("t", 7, { signal: controller.signal })
      );
      expect(err).toBe(reason);
    });

    it("refuses to send a token to another host", async function () {
      const err = await rejection(
        request.request("GET", "https://example.com/x", { token: "t" })
      );
      expect(err.message).toContain("example.com");
    });

    it("follows pagination", async function () {
      nock(API)
        .get("/user/installations")
        .query({ per_page: 100 })
        .reply(
          200,
          { installations: [{ id: 1 }, { id: 2 }] },
          {
            Link:
              '<https://api.github.com/user/installations?per_page=100&page=2>; rel="next", ' +
              '<https://api.github.com/user/installations?per_page=100&page=2>; rel="last"',
          }
        )
        .get("/user/installations")
        .query({ per_page: 100, page: 2 })
        .reply(200, { installations: [{ id: 3 }] });

      const installations = await api.listUserInstallations("ghu_token");
      expect(installations.map((i) => i.id)).toEqual([1, 2, 3]);
    });
  });

  describe("helpers", function () {
    it("reads a branch's commit and tree", async function () {
      nock(API)
        .get("/repos/octo%20cat/blog/branches/feature/x")
        .reply(200, {
          name: "feature/x",
          commit: { sha: "c1", commit: { tree: { sha: "t1" } } },
        });

      expect(await api.getBranch("t", "octo cat", "blog", "feature/x")).toEqual(
        { name: "feature/x", sha: "c1", tree_sha: "t1" }
      );
    });

    it("reports a truncated tree", async function () {
      nock(API)
        .get("/repos/o/r/git/trees/t1")
        .query({ recursive: 1 })
        .reply(200, { sha: "t1", truncated: true, tree: [{ path: "a" }] });

      const tree = await api.getTree("t", "o", "r", "t1", { recursive: true });
      expect(tree.truncated).toBe(true);
      expect(tree.tree).toEqual([{ path: "a" }]);
    });

    it("downloads a blob as bytes", async function () {
      const bytes = Buffer.from([0, 1, 2, 255]);
      nock(API)
        .matchHeader("accept", "application/vnd.github.raw+json")
        .get("/repos/o/r/git/blobs/b1")
        .reply(200, bytes, { "Content-Type": "application/vnd.github.raw" });

      const blob = await api.getBlob("t", "o", "r", "b1");
      expect(Buffer.isBuffer(blob)).toBe(true);
      expect(blob.equals(bytes)).toBe(true);
    });

    it("compares commits", async function () {
      nock(API)
        .get("/repos/o/r/compare/a1...b2")
        .query(true)
        .reply(200, {
          status: "ahead",
          ahead_by: 2,
          behind_by: 0,
          total_commits: 2,
          files: [
            { filename: "a.md", status: "added", sha: "s1", patch: "..." },
            {
              filename: "c.md",
              status: "renamed",
              previous_filename: "b.md",
              sha: "s2",
            },
          ],
        });

      const comparison = await api.compareCommits("t", "o", "r", "a1", "b2");
      expect(comparison).toEqual({
        status: "ahead",
        ahead_by: 2,
        behind_by: 0,
        total_commits: 2,
        files_truncated: false,
        files: [
          {
            filename: "a.md",
            status: "added",
            previous_filename: undefined,
            sha: "s1",
          },
          {
            filename: "c.md",
            status: "renamed",
            previous_filename: "b.md",
            sha: "s2",
          },
        ],
      });
    });

    it("says when a comparison lists GitHub's most files", async function () {
      const files = [];
      for (let i = 0; i < 300; i++) files.push({ filename: i + ".md" });
      nock(API)
        .get("/repos/o/r/compare/a1...b2")
        .query(true)
        .reply(200, { status: "ahead", total_commits: 1, files });

      const comparison = await api.compareCommits("t", "o", "r", "a1", "b2");
      expect(comparison.files_truncated).toBe(true);
    });

    it("tells an empty repository apart", async function () {
      nock(API)
        .get("/repos/o/r/git/ref/heads/main")
        .reply(409, { message: "Git Repository is empty." });

      const err = await rejection(api.getRef("t", "o", "r", "heads/main"));
      expect(err.code).toBe("GITHUB_EMPTY_REPOSITORY");
    });

    it("updates a ref without forcing it", async function () {
      nock(API)
        .patch("/repos/o/r/git/refs/heads/main", { sha: "c2", force: false })
        .reply(200, { ref: "refs/heads/main", object: { sha: "c2" } });

      expect(
        await api.updateRef("t", "o", "r", "refs/heads/main", "c2")
      ).toEqual({ ref: "refs/heads/main", sha: "c2" });
    });

    it("uploads a blob as base64", async function () {
      nock(API)
        .post("/repos/o/r/git/blobs", {
          content: Buffer.from("hello").toString("base64"),
          encoding: "base64",
        })
        .reply(201, { sha: "b1" });

      expect(await api.createBlob("t", "o", "r", Buffer.from("hello"))).toBe(
        "b1"
      );
    });

    it("writes a file with the Contents API", async function () {
      nock(API)
        .put("/repos/o/r/contents/docs/a%20b.md", {
          message: "Update a b.md",
          content: Buffer.from("hi").toString("base64"),
          sha: "old",
          branch: "main",
        })
        .reply(200, { content: { sha: "new" }, commit: { sha: "c3" } });

      const result = await api.putContents("t", "o", "r", "docs/a b.md", {
        message: "Update a b.md",
        contents: "hi",
        sha: "old",
        branch: "main",
      });
      expect(result.commit.sha).toBe("c3");
    });
  });

  describe("installation tokens", function () {
    function mintReply(token, expiresInMs) {
      return {
        token,
        expires_at: new Date(Date.now() + expiresInMs).toISOString(),
      };
    }

    it("mints a token with the App's JWT", async function () {
      let jwt;
      nock(API)
        .post("/app/installations/99/access_tokens")
        .reply(function () {
          jwt = []
            .concat(this.req.headers.authorization)[0]
            .replace("Bearer ", "");
          return [201, mintReply("ghs_one", 60 * 60 * 1000)];
        });

      expect(await api.installationToken(99)).toBe("ghs_one");
      expect(verifyJWT(jwt)).toBe(true);
    });

    it("keeps a token until five minutes before it expires", async function () {
      nock(API)
        .post("/app/installations/99/access_tokens")
        .reply(201, mintReply("ghs_one", 60 * 60 * 1000));

      expect(await api.installationToken(99)).toBe("ghs_one");
      // A second mint would find no interceptor and fail
      expect(await api.installationToken(99)).toBe("ghs_one");

      // Four minutes from expiry it mints another
      tokens._cache.get("99").expires_at = Date.now() + 4 * 60 * 1000;
      nock(API)
        .post("/app/installations/99/access_tokens")
        .reply(201, mintReply("ghs_two", 60 * 60 * 1000));

      expect(await api.installationToken(99)).toBe("ghs_two");
    });

    it("shares one mint between callers at once", async function () {
      nock(API)
        .post("/app/installations/99/access_tokens")
        .delay(20)
        .reply(201, mintReply("ghs_one", 60 * 60 * 1000));

      const minted = await Promise.all([
        api.installationToken(99),
        api.installationToken(99),
      ]);
      expect(minted).toEqual(["ghs_one", "ghs_one"]);
    });

    it("mints again once forgotten", async function () {
      nock(API)
        .post("/app/installations/99/access_tokens")
        .reply(201, mintReply("ghs_one", 60 * 60 * 1000))
        .post("/app/installations/99/access_tokens")
        .reply(201, mintReply("ghs_two", 60 * 60 * 1000));

      expect(await api.installationToken(99)).toBe("ghs_one");
      api.forgetInstallationToken(99);
      expect(await api.installationToken(99)).toBe("ghs_two");
    });
  });

  describe("OAuth", function () {
    it("exchanges a code for tokens with their expiry", async function () {
      nock("https://github.com")
        .matchHeader("accept", "application/json")
        .post("/login/oauth/access_token", {
          client_id: "Iv1.spec",
          client_secret: "client-secret",
          code: "abc",
          redirect_uri: "https://blot.im/clients/github/authenticate",
        })
        .reply(200, {
          access_token: "ghu_user",
          expires_in: 28800,
          refresh_token: "ghr_refresh",
          refresh_token_expires_in: 15811200,
          token_type: "bearer",
        });

      const before = Date.now();
      const result = await api.exchangeCode(
        "abc",
        "https://blot.im/clients/github/authenticate"
      );

      expect(result.access_token).toBe("ghu_user");
      expect(result.refresh_token).toBe("ghr_refresh");
      expect(result.expires_at).toBeGreaterThanOrEqual(before + 28800 * 1000);
      expect(result.expires_at).toBeLessThan(before + 28800 * 1000 + 5000);
      expect(result.refresh_token_expires_at).toBeGreaterThanOrEqual(
        before + 15811200 * 1000
      );
    });

    it("refreshes a user token", async function () {
      nock("https://github.com")
        .post("/login/oauth/access_token", {
          client_id: "Iv1.spec",
          client_secret: "client-secret",
          grant_type: "refresh_token",
          refresh_token: "ghr_refresh",
        })
        .reply(200, { access_token: "ghu_new", refresh_token: "ghr_new" });

      const result = await api.refreshUserToken("ghr_refresh");
      expect(result).toEqual({
        access_token: "ghu_new",
        refresh_token: "ghr_new",
        expires_at: 0,
        refresh_token_expires_at: 0,
      });
    });

    it("turns an error answered with 200 into a thrown error", async function () {
      nock("https://github.com").post("/login/oauth/access_token").reply(200, {
        error: "bad_verification_code",
        error_description: "The code passed is incorrect or expired.",
      });

      const err = await rejection(api.exchangeCode("stale"));
      expect(err.code).toBe("GITHUB_OAUTH_BAD_VERIFICATION_CODE");
      expect(err.message).toContain("incorrect or expired");
    });
  });
});
