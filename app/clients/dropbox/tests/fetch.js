// The Dropbox SDK runs on Node's built-in fetch through util/fetch.js. These
// specs drive it against a local server to check what the SDK and our error
// checks rely on: downloads, network errors and aborts.
describe("dropbox fetch", function () {
  const http = require("http");
  const net = require("net");
  const { once } = require("events");
  const { Dropbox } = require("dropbox");
  const fetch = require("../util/fetch");
  const retryRequest = require("../util/retryRequest");
  const cancelled = require("../util/cancelled");
  const { isRetryable } = require("../util/classifyError");

  const originalDelays = retryRequest.delays;
  const file = Buffer.from([0, 1, 2, 255, 254, 253]);
  let server, origin, sockets;

  // A client whose requests go to the local server instead of Dropbox
  const client = (options = {}) =>
    new Dropbox({
      accessToken: "token",
      fetch: (url, init) =>
        fetch(url.replace(/^https:\/\/[^/]+/, origin), {
          ...init,
          signal: options.signal,
        }),
    });

  beforeEach(async function () {
    retryRequest.delays = [1, 1, 1];
    sockets = new Set();
    server = http.createServer(function (req, res) {
      if (req.url === "/2/files/download") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Dropbox-API-Result": JSON.stringify({ name: "a.bin" }),
        });
        return res.end(file);
      }

      if (req.url === "/2/users/get_current_account") {
        // Dropbox refuses a POST without a Content-Length
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({ length: req.headers["content-length"] })
        );
      }

      // Sends part of a download, then hangs or drops the connection
      res.writeHead(200, {
        "Content-Length": 1000,
        "Dropbox-API-Result": JSON.stringify({ name: "a.bin" }),
      });
      res.write("partial");
      if (req.url === "/2/files/get_thumbnail_v2") req.socket.destroy();
    });
    server.on("connection", (socket) => sockets.add(socket));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
  });

  afterEach(async function () {
    retryRequest.delays = originalDelays;
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, "close");
  });

  it("downloads a file into a buffer", async function () {
    const { result } = await client().filesDownload({ path: "/a.bin" });
    expect(Buffer.isBuffer(result.fileBinary)).toBe(true);
    expect(result.fileBinary.equals(file)).toBe(true);
    expect(result.name).toEqual("a.bin");
  });

  it("sends a Content-Length on a call without arguments", async function () {
    const { result } = await client().usersGetCurrentAccount();
    expect(result.length).toEqual("0");
  });

  it("retries a refused connection", async function () {
    // A port nothing listens on
    const closed = net.createServer().listen(0, "127.0.0.1");
    await once(closed, "listening");
    const port = closed.address().port;
    closed.close();
    await once(closed, "close");

    let calls = 0;
    const result = await retryRequest(async function () {
      if (++calls === 1) {
        await fetch("http://127.0.0.1:" + port + "/", { method: "POST" });
      }
      return "ok";
    });
    expect(result).toEqual("ok");
    expect(calls).toEqual(2);
  });

  it("retries a connection dropped part way through a download", async function () {
    let error;
    try {
      await client().filesGetThumbnailV2({ resource: { ".tag": "path" } });
    } catch (err) {
      error = err;
    }
    expect(fetch.isNetworkError(error)).toBe(true);
    expect(isRetryable(error)).toBe(true);
    expect(cancelled(error)).toBe(false);

    let calls = 0;
    await retryRequest(async function () {
      if (++calls === 1) throw error;
    });
    expect(calls).toEqual(2);
  });

  it("treats a download cut off by the lock's signal as cancelled", async function () {
    const controller = new AbortController();
    const reason = Object.assign(new Error("Sync cancelled"), {
      code: "ECANCELED",
    });
    setTimeout(() => controller.abort(reason), 50);

    let error;
    try {
      await client({ signal: controller.signal }).filesGetPreview({
        path: "/a.bin",
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBe(reason);
    expect(cancelled(error)).toBe(true);
    expect(isRetryable(error)).toBe(false);
    expect(fetch.isNetworkError(error)).toBe(false);
  });

  it("treats a request cut off by a signal without a reason as cancelled", async function () {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    let error;
    try {
      await client({ signal: controller.signal }).filesGetPreview({
        path: "/a.bin",
      });
    } catch (err) {
      error = err;
    }
    expect(error.name).toEqual("AbortError");
    expect(cancelled(error)).toBe(true);
    expect(isRetryable(error)).toBe(false);
    expect(fetch.isNetworkError(error)).toBe(false);
  });
});
