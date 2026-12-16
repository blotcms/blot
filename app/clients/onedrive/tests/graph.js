const { Readable } = require("stream");
const database = require("../database");
const Graph = require("../util/graph");
const fetch = require("../util/fetch");
const throttle = require("../util/throttle");
const redis = require("../../../models/client");

function response(status, body, headers = {}) {
  const lower = {};
  for (const name in headers) lower[name.toLowerCase()] = headers[name];
  const text =
    body === undefined || body === null
      ? ""
      : typeof body === "string"
        ? body
        : JSON.stringify(body);

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] || null },
    text: async () => text,
    // Node's fetch gives a web stream
    body: Readable.toWeb(Readable.from([Buffer.from(text)])),
  };
}

describe("onedrive graph", function () {
  global.test.blog();

  let original, calls, queue;

  // Answers each call with the next queued response (or a function of it)
  function respond(...responses) {
    queue = responses;
    fetch.impl = async (url, options) => {
      calls.push({ url, options });
      const next = queue.shift();
      if (!next) throw new Error("Unexpected request " + url);
      return typeof next === "function" ? next(url, options) : next;
    };
  }

  beforeEach(async function () {
    original = fetch.impl;
    calls = [];
    await database.set(this.blog.id, {
      account_id: "graph-" + this.blog.id,
      refresh_token: "refresh",
      access_token: "access",
      access_token_expires: Date.now() + 3600 * 1000,
      folder_id: "folder",
    });
  });

  afterEach(async function () {
    fetch.impl = original;
    await redis.del(
      "clients:onedrive:account:graph-" + this.blog.id + ":throttled"
    );
    await database.drop(this.blog.id);
  });

  it("sends the token and parses JSON", async function () {
    const graph = await Graph(this.blog.id);
    respond(response(200, { id: "me" }));

    expect(await graph.request("GET", "/me")).toEqual({ id: "me" });
    expect(calls[0].url).toBe("https://graph.microsoft.com/v1.0/me");
    expect(calls[0].options.headers.Authorization).toBe("Bearer access");
    expect(graph.account.folder_id).toBe("folder");
  });

  it("returns null for 204 and sends JSON bodies and queries", async function () {
    const graph = await Graph(this.blog.id);
    respond(response(204));

    expect(
      await graph.request("POST", "/x", { body: { a: 1 }, query: { b: "c d" } })
    ).toBe(null);
    expect(calls[0].url).toBe("https://graph.microsoft.com/v1.0/x?b=c+d");
    expect(calls[0].options.body).toBe('{"a":1}');
    expect(calls[0].options.headers["Content-Type"]).toBe("application/json");
  });

  it("accepts a full URL", async function () {
    const graph = await Graph(this.blog.id);
    respond(response(200, { value: [] }));

    await graph.request("GET", "https://graph.microsoft.com/v1.0/next?token=1");
    expect(calls[0].url).toBe("https://graph.microsoft.com/v1.0/next?token=1");
  });

  it("retries a 429 after Retry-After and gives up after 5 attempts", async function () {
    const graph = await Graph(this.blog.id);
    const throttled = () =>
      response(
        429,
        { error: { code: "activityLimitReached" } },
        {
          "Retry-After": "0",
        }
      );

    respond(throttled(), throttled(), response(200, { ok: true }));
    expect(await graph.request("GET", "/me")).toEqual({ ok: true });
    expect(calls.length).toBe(3);

    calls = [];
    respond(throttled, throttled, throttled, throttled, throttled, throttled);
    let error;
    try {
      await graph.request("GET", "/me");
    } catch (e) {
      error = e;
    }
    expect(error.status).toBe(429);
    expect(error.code).toBe("activityLimitReached");
    expect(error.retryAfter).toBe(0);
    expect(calls.length).toBe(5);
  });

  it("refreshes the token once on 401 and retries", async function () {
    const graph = await Graph(this.blog.id);

    respond(
      response(401, { error: { code: "InvalidAuthenticationToken" } }),
      // the token endpoint
      response(200, {
        access_token: "fresh",
        refresh_token: "rotated",
        expires_in: 3600,
      }),
      response(200, { id: "me" })
    );
    // The token endpoint answers with a json() the oauth module reads
    queue[1] = (() => {
      const res = response(200, {});
      res.json = async () => ({
        access_token: "fresh",
        refresh_token: "rotated",
        expires_in: 3600,
      });
      return res;
    })();

    expect(await graph.request("GET", "/me")).toEqual({ id: "me" });
    expect(calls.length).toBe(3);
    expect(calls[2].options.headers.Authorization).toBe("Bearer fresh");
    expect((await database.get(this.blog.id)).refresh_token).toBe("rotated");
  });

  it("throws a second 401 instead of looping", async function () {
    const graph = await Graph(this.blog.id);
    const unauthorized = () =>
      response(401, { error: { code: "InvalidAuthenticationToken" } });
    const token = () => {
      const res = response(200, {});
      res.json = async () => ({ access_token: "fresh", expires_in: 3600 });
      return res;
    };

    respond(unauthorized(), token(), unauthorized());

    let error;
    try {
      await graph.request("GET", "/me");
    } catch (e) {
      error = e;
    }
    expect(error.status).toBe(401);
    expect(calls.length).toBe(3);
  });

  it("exposes the Location of a 410", async function () {
    const graph = await Graph(this.blog.id);
    respond(
      response(
        410,
        { error: { code: "resyncRequired" } },
        {
          Location: "https://graph.microsoft.com/v1.0/delta?token=restart",
        }
      )
    );

    let error;
    try {
      await graph.request("GET", "/me/drive/items/folder/delta");
    } catch (e) {
      error = e;
    }
    expect(error.status).toBe(410);
    expect(error.code).toBe("resyncRequired");
    expect(error.location).toBe(
      "https://graph.microsoft.com/v1.0/delta?token=restart"
    );
  });

  it("does not retry a 400", async function () {
    const graph = await Graph(this.blog.id);
    respond(response(400, { error: { code: "invalidRequest" } }));

    let error;
    try {
      await graph.request("GET", "/x");
    } catch (e) {
      error = e;
    }
    expect(error.status).toBe(400);
    expect(calls.length).toBe(1);
  });

  it("downloads from the redirect without the Authorization header", async function () {
    const graph = await Graph(this.blog.id);
    respond(
      response(302, "", { Location: "https://files.example.com/blob?sig=1" }),
      response(200, "file bytes")
    );

    const stream = await graph.download("item 1");
    let data = "";
    for await (const chunk of stream) data += chunk;

    expect(data).toBe("file bytes");
    expect(calls[0].url).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/items/item%201/content"
    );
    expect(calls[0].options.headers.Authorization).toBe("Bearer access");
    expect(calls[1].url).toBe("https://files.example.com/blob?sig=1");
    expect(calls[1].options.headers.Authorization).toBeUndefined();
  });

  it("retries a network failure", async function () {
    const graph = await Graph(this.blog.id);
    const failed = () => {
      const err = new TypeError("fetch failed");
      err.code = "ECONNRESET";
      throw err;
    };
    respond(failed, response(200, { id: "me" }));

    expect(await graph.request("GET", "/me")).toEqual({ id: "me" });
    expect(calls.length).toBe(2);
  });

  it("downloads and uploads streams through Node's fetch", async function () {
    const http = require("http");
    const fs = require("fs");
    const { join } = require("path");
    const os = require("os");
    let received = null;
    const server = http.createServer((req, res) => {
      if (req.method === "GET") return res.end("file bytes");
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        received = {
          body: Buffer.concat(chunks).toString(),
          length: req.headers["content-length"],
        };
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "new" }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const local = "http://127.0.0.1:" + server.address().port;
    const tmp = join(os.tmpdir(), "onedrive-graph-spec-" + Date.now());

    try {
      const graph = await Graph(this.blog.id);
      respond(
        response(302, "", { Location: local + "/blob" }),
        (url, options) => original(url, options)
      );

      const stream = await graph.download("item");
      let data = "";
      for await (const chunk of stream) data += chunk;
      expect(data).toBe("file bytes");

      // The upload goes to the local server in place of Graph
      await fs.promises.writeFile(tmp, "uploaded");
      respond((url, options) => original(local + "/put", options));
      const item = await graph.upload(
        "parent",
        "a.txt",
        fs.createReadStream(tmp),
        8
      );
      expect(item).toEqual({ id: "new" });
      expect(received).toEqual({ body: "uploaded", length: "8" });
    } finally {
      await fs.promises.rm(tmp, { force: true });
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("uploads with a simple PUT, encoding each path segment", async function () {
    const graph = await Graph(this.blog.id);
    respond(response(201, { id: "new", name: "a b#.txt" }));

    const item = await graph.upload(
      "parent",
      "/dir one/a b#.txt",
      Buffer.from("hi"),
      2
    );

    expect(item.id).toBe("new");
    expect(calls[0].options.method).toBe("PUT");
    expect(calls[0].url).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/items/parent:/dir%20one/a%20b%23.txt:/content?@microsoft.graph.conflictBehavior=replace"
    );
    expect(calls[0].options.headers["Content-Length"]).toBe("2");
  });

  it("counts a 404 on delete as done", async function () {
    const graph = await Graph(this.blog.id);
    respond(response(404, { error: { code: "itemNotFound" } }));
    await graph.delete("gone");

    respond(response(204));
    await graph.delete("here");
    expect(calls[1].options.method).toBe("DELETE");

    respond(response(403, { error: { code: "accessDenied" } }));
    let error;
    try {
      await graph.delete("locked");
    } catch (e) {
      error = e;
    }
    expect(error.status).toBe(403);
  });

  it("stops at once when the signal aborts", async function () {
    const controller = new AbortController();
    const graph = await Graph(this.blog.id, { signal: controller.signal });
    respond(response(429, {}, { "Retry-After": "30" }));

    const pending = graph.request("GET", "/me");
    setTimeout(() => controller.abort(), 20);

    let error;
    try {
      await pending;
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(error.name === "AbortError" || error.code === "ECANCELED").toBe(
      true
    );
    expect(calls.length).toBe(1);
  });
  describe("throttling", function () {
    const account = (blog) => "graph-" + blog.id;

    it("pauses the account for Retry-After and gives up on a long one", async function () {
      const graph = await Graph(this.blog.id);
      respond(response(429, {}, { "Retry-After": "120" }));

      let error;
      try {
        await graph.request("GET", "/me");
      } catch (e) {
        error = e;
      }
      expect(error.status).toBe(429);
      expect(calls.length).toBe(1);

      const paused = await throttle.pausedFor(account(this.blog));
      expect(paused).toBeGreaterThan(110 * 1000);
      expect(paused).toBeLessThanOrEqual(120 * 1000);

      // Later requests aren't sent until the pause is over
      calls = [];
      error = undefined;
      try {
        await graph.request("GET", "/me");
      } catch (e) {
        error = e;
      }
      expect(error.code).toBe("throttledByBlot");
      expect(calls.length).toBe(0);
    });

    it("waits out a short Retry-After before trying again", async function () {
      const graph = await Graph(this.blog.id);
      respond(
        response(503, {}, { "Retry-After": "1" }),
        response(200, { ok: true })
      );

      const started = Date.now();
      expect(await graph.request("GET", "/me")).toEqual({ ok: true });
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(calls.length).toBe(2);
    });

    it("sends once without retries for the poller", async function () {
      const graph = await Graph(this.blog.id);
      respond(response(429, {}, { "Retry-After": "1" }));

      let error;
      try {
        await graph.request("GET", "/me", { retry: false });
      } catch (e) {
        error = e;
      }
      expect(error.status).toBe(429);
      expect(calls.length).toBe(1);
      expect(await throttle.pausedFor(account(this.blog))).toBeGreaterThan(0);
    });

    it("doesn't retry a migrated account's 503", async function () {
      const graph = await Graph(this.blog.id);
      respond(
        response(503, {
          error: {
            code: "ExtensionError",
            message: "User content migrated. Cannot access disabled item.",
          },
        })
      );

      let error;
      try {
        await graph.request("POST", "/subscriptions", { body: {} });
      } catch (e) {
        error = e;
      }
      expect(throttle.isContentMigrated(error)).toBe(true);
      expect(calls.length).toBe(1);
      expect(await throttle.pausedFor(account(this.blog))).toBe(0);
    });

    it("retries a 503 without Retry-After as an outage", async function () {
      const graph = await Graph(this.blog.id);
      respond(response(503, {}), response(200, { ok: true }));

      expect(await graph.request("GET", "/me")).toEqual({ ok: true });
      expect(calls.length).toBe(2);
      expect(await throttle.pausedFor(account(this.blog))).toBe(0);
    });
  });
});
