// The test server and hooks shared by the screenshot specs: index.js is the
// smoke check that runs on every change, slow.js the rest (nightly only,
// scripts/tests/ci/nightly.json). Call it inside a describe().
const express = require("express");
const screenshot = require("../index.js");
const fs = require("fs-extra");

module.exports = function setup() {
  let server;
  const state = {
    previewReloadRequests: 0,
    neverIdlePageRequests: 0,
    requestTimes: [],
  };
  const streams = new Set();
  const hangingResponses = new Set();

  global.test.timeout(60 * 1000); // 60s

  const port = 7623;
  const site = `http://localhost:${port}`;
  const path = __dirname + "/data/screenshot.png";
  const expectedPath = __dirname + "/expected.png";

  beforeAll((done) => {
    const app = express();

    // Return 404 for favicon requests
    app.get("/favicon.ico", (req, res) => {
      res.status(404).send("Not found");
    });

    // Stays open on purpose: this is the preview reload stream. A screenshot
    // that waits for a quiet network has to ignore it, or navigation times out.
    app.get("/__blot/preview/reload", (req, res) => {
      state.previewReloadRequests++;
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
      state.neverIdlePageRequests++;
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
      state.requestTimes.push(Date.now());
      console.log(`Request ${state.requestTimes.length} received`);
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
    state.requestTimes = [];
    state.previewReloadRequests = 0;
    state.neverIdlePageRequests = 0;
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

  return { site, path, expectedPath, state, streams };
};
