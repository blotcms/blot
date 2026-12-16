const express = require("express");
const screenshot = require("../index.js");
const fs = require("fs-extra");
const hashFile = require("helper/hashFile");

describe("screenshot plugin", function () {
  let server;
  const streams = new Set();
  let previewReloadRequests = 0;
  let neverIdlePageRequests = 0;
  const hangingResponses = new Set();

  global.test.timeout(60 * 1000); // 60s

  const port = 7623;
  const site = `http://localhost:${port}`;
  const path = __dirname + "/data/screenshot.png";
  const expectedPath = __dirname + "/expected.png";
  let requestTimes = [];

  beforeAll((done) => {
    const app = express();

    // Return 404 for favicon requests
    app.get("/favicon.ico", (req, res) => {
      res.status(404).send("Not found");
    });

    // Stays open on purpose: this is the preview reload stream. A screenshot
    // that waits for a quiet network has to ignore it, or navigation times out.
    app.get("/__blot/preview/reload", (req, res) => {
      previewReloadRequests++;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("retry: 10000\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
    });

    app.get("/with-preview-reload", (req, res) => {
      res.send(
        "<html><head><style>body{background:white}</style></head><body><h1>Hello, world!</h1><script>new EventSource('/__blot/preview/reload').onmessage = function () { window.location.reload(); };</script></body></html>"
      );
    });

    app.get("/not-found", (req, res) => {
      res
        .status(404)
        .send(
          "<html><head><style>body{background:white}</style></head><body><h1>Not found</h1></body></html>"
        );
    });

    // Never answers, like the long-lived fetch some sites leave open, which
    // stops the network from ever going idle.
    app.get("/never-responds", (req, res) => {
      hangingResponses.add(res);
      res.on("close", () => hangingResponses.delete(res));
    });

    app.get("/never-idle", (req, res) => {
      neverIdlePageRequests++;
      res.send(
        "<html><head><style>body{background:white}</style></head><body><h1>Hello, world!</h1><script>fetch('/never-responds').catch(function () {});</script></body></html>"
      );
    });

    // An image that never arrives holds back the load event
    app.get("/never-loads", (req, res) => {
      res.send(
        "<html><head><style>body{background:white}</style></head><body><h1>Hello, world!</h1><img src='/never-responds'></body></html>"
      );
    });

    // Track request times for rate limiting tests
    app.use((req, res, next) => {
      requestTimes.push(Date.now());
      console.log(`Request ${requestTimes.length} received`);
      next();
    });

    app.get("/", (req, res) => {
      console.log("sending response");
      res.send(
        "<html><head><style>body{background:white}</style></head><body><h1>Hello, world!</h1></body></html>"
      );
    });

    server = app.listen(port, done);
  });

  beforeEach(() => {
    requestTimes = [];
    previewReloadRequests = 0;
    neverIdlePageRequests = 0;
    // Clean up any leftover screenshots
    if (fs.existsSync(path)) {
      fs.unlinkSync(path);
    }
  });

  afterEach(() => {
    screenshot.configure({ minTime: screenshot.MIN_TIME_BETWEEN_OPS });
    for (const res of hangingResponses) res.end();
  });

  afterAll(() => {
    console.log("Closing server");
    for (const res of streams) res.end();
    for (const res of hangingResponses) res.end();
    server.close();
  });

  it("creates matching screenshot", async function () {
    const expectedHash = await hashFile(expectedPath);
    await screenshot(site, path);
    expect(fs.existsSync(path)).toBe(true);
    const hash = await hashFile(path);

    if (hash !== expectedHash) {
      throw new Error(
        `Screenshot does not match expected hash, please check ./data/screenshot.png`
      );
    }

    fs.unlinkSync(path);
  });

  it("screenshots a page that keeps the preview reload stream open", async function () {
    const expectedHash = await hashFile(expectedPath);
    await screenshot(`${site}/with-preview-reload`, path);
    expect(fs.existsSync(path)).toBe(true);
    const hash = await hashFile(path);
    expect(hash).toBe(expectedHash);
    expect(previewReloadRequests).toBe(0);
    expect(streams.size).toBe(0);
    fs.unlinkSync(path);
  });

  it("screenshots a page that responds with an error status", async function () {
    await screenshot(`${site}/not-found`, path);
    expect(fs.existsSync(path)).toBe(true);
    fs.unlinkSync(path);
  });

  it("screenshots a page whose network never goes idle without retrying", async function () {
    const started = Date.now();
    await screenshot(`${site}/never-idle`, path);
    // RENDER_GRACE (8s) plus overhead, rather than three timed-out attempts
    expect(Date.now() - started).toBeLessThan(15 * 1000);
    expect(fs.existsSync(path)).toBe(true);
    expect(neverIdlePageRequests).toBe(1);
    fs.unlinkSync(path);
  });

  it("screenshots a page whose load event never fires", async function () {
    const started = Date.now();
    await screenshot(`${site}/never-loads`, path);
    expect(Date.now() - started).toBeLessThan(15 * 1000);
    expect(fs.existsSync(path)).toBe(true);
    fs.unlinkSync(path);
  });

  it("handles browser restarts smoothly", async function () {
    const requests = 10; // Reduced number of requests for stability

    // 10 requests at 800ms still run well past the restart at 2s
    screenshot.configure({ minTime: 800 });
    const paths = Array.from(
      { length: requests },
      (_, i) => `${__dirname}/data/screenshot_${i}.png`
    );

    console.log(`Starting restart with ${requests} requests`);
    console.log(paths);

    setTimeout(() => {
      // Wait 2 seconds to ensure some requests have started
      screenshot.restart();
    }, 2000);

    // Issue screenshot requests in parallel and await all to finish
    // this should take ~8 seconds
    await Promise.all(paths.map((p) => screenshot(site, p)));

    // Cleanup
    for (const p of paths) {
      if (fs.existsSync(p)) {
        const expectedHash = await hashFile(expectedPath);
        const hash = await hashFile(p);
        if (hash !== expectedHash) {
          throw new Error(
            `Screenshot at ${p} does not match expected hash, please check the file.`
          );
        }
        fs.unlinkSync(p);
      }
    }
  });

  it("respects rate limiting", async function () {
    const requests = 10;

    // Pacing stays comfortably above the 500ms average asserted below
    screenshot.configure({ minTime: 800 });
    const paths = Array.from(
      { length: requests },
      (_, i) => `${__dirname}/data/screenshot_${i}.png`
    );

    console.log(`Starting rate limiting test with ${requests} requests`);
    console.log(paths);

    // Execute requests in parallel and await all to finish
    await Promise.all(paths.map((p) => screenshot(site, p)));

    // Log the requests and their corresponding times
    console.log(
      requestTimes.map((t, i) => `Request ${i + 1}: ${t}`).join("\n")
    );

    // Check time differences between requests
    const timeDiffs = [];
    for (let i = 1; i < requestTimes.length; i++) {
      timeDiffs.push(requestTimes[i] - requestTimes[i - 1]);
    }

    // log the time differences, e.g. 'Diff between req 1 and 2: 1000ms'
    console.log(
      timeDiffs
        .map((diff, i) => `Diff between req ${i + 1} and ${i + 2}: ${diff}ms`)
        .join("\n")
    );

    // calculate the average time difference
    const averageDiff = timeDiffs.reduce((a, b) => a + b) / timeDiffs.length;

    // verify the average time difference is greater than 500ms
    expect(averageDiff).toBeGreaterThan(500);

    // Cleanup
    for (const p of paths) {
      if (fs.existsSync(p)) {
        const expectedHash = await hashFile(expectedPath);
        const hash = await hashFile(p);
        if (hash !== expectedHash) {
          throw new Error(
            `Screenshot at ${p} does not match expected hash, please check the file.`
          );
        }
        fs.unlinkSync(p);
      }
    }
  });
});

describe("screenshot.failureKind", function () {
  const kind = (code) =>
    screenshot.failureKind(new Error("net::ERR_" + code + " at https://x/"));

  it("treats broken HTTPS as permanent", function () {
    for (const code of [
      "CERT_AUTHORITY_INVALID",
      "SSL_PROTOCOL_ERROR",
      "SSL_UNRECOGNIZED_NAME_ALERT",
      "SSL_VERSION_OR_CIPHER_MISMATCH",
      "SSL_KEY_USAGE_INCOMPATIBLE",
      "BAD_SSL_CLIENT_AUTH_CERT",
    ])
      expect(kind(code)).toBe("permanent", code);
  });

  it("keeps transient network errors retryable", function () {
    for (const code of [
      "CONNECTION_RESET",
      "CONNECTION_REFUSED",
      "CONNECTION_CLOSED",
      "CONNECTION_TIMED_OUT",
      "NETWORK_CHANGED",
      "ADDRESS_UNREACHABLE",
      "HTTP2_PROTOCOL_ERROR",
    ])
      expect(kind(code)).toBe(null, code);
  });
});
