const http = require("http");
const { Readable } = require("stream");
const fetch = require("../util/fetch");
const { classify, isRetryable } = require("../util/classifyError");

describe("onedrive fetch", function () {
  let server, base;

  beforeAll(async function () {
    server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "https://files.example.com/blob" });
        return res.end();
      }
      if (req.url === "/hang") return;
      let bytes = 0;
      req.on("data", (chunk) => (bytes += chunk.length));
      req.on("end", () =>
        res.end(
          JSON.stringify({
            bytes,
            length: req.headers["content-length"] || null,
          })
        )
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + server.address().port;
  });

  afterAll(async function () {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("sends a Node stream body with its Content-Length", async function () {
    const res = await fetch(base + "/upload", {
      method: "PUT",
      headers: { "Content-Length": "5" },
      body: Readable.from([Buffer.from("he"), Buffer.from("llo")]),
    });
    expect(await res.json()).toEqual({ bytes: 5, length: "5" });
  });

  it("returns a redirect without following it", async function () {
    const res = await fetch(base + "/redirect", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://files.example.com/blob");
  });

  it("rejects with the signal's reason, which still counts as cancelled", async function () {
    const controller = new AbortController();
    const reason = new Error("Sync cancelled");
    reason.code = "ECANCELED";
    setTimeout(() => controller.abort(reason), 20);

    let error;
    try {
      await fetch(base + "/hang", { signal: controller.signal });
    } catch (e) {
      error = e;
    }
    expect(error).toBe(reason);
    expect(isRetryable(error)).toBe(false);
  });

  it("rejects with an AbortError without a reason", async function () {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    let error;
    try {
      await fetch(base + "/hang", { signal: controller.signal });
    } catch (e) {
      error = e;
    }
    expect(error.name).toBe("AbortError");
    expect(classify(error).persist).toBe(false);
    expect(isRetryable(error)).toBe(false);
  });

  it("puts a network failure's code on the error, and retries it", async function () {
    // A port nothing listens on
    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = closed.address().port;
    await new Promise((resolve) => closed.close(resolve));

    let error;
    try {
      await fetch("http://127.0.0.1:" + port + "/");
    } catch (e) {
      error = e;
    }
    expect(error.message).toBe("fetch failed");
    expect(error.code).toBe("ECONNREFUSED");
    expect(classify(error).persist).toBe(false);
    expect(isRetryable(error)).toBe(true);
  });
});
