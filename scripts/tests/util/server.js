const Express = require("express");
const trace = require("../../../app/helper/trace");
const checkBrokenLinks = require("./checkBrokenLinks");

module.exports = function (router) {
  let server;
  const port = 8919;

  if (!router || !router.use) {
    throw new Error("router must be an express router");
  }

  beforeAll(function (done) {
    this.origin = `http://localhost:${port}`;

    // Move the fetch function definition to a beforeEach hook
    // so it has access to the latest this.Cookie value
    const app = Express();
    app.set("query parser", "extended"); // as app/server.js

    app.use((req, res, next) => {
      req.headers["host"] = req.headers["x-forwarded-host"];
      req.headers["X-Forwarded-Proto"] =
        req.headers["X-Forwarded-Proto"] || "https";
      req.headers["x-forwarded-proto"] =
        req.headers["x-forwarded-proto"] || "https";
      next();
    });

    app.use(trace.init);
    app.use(require("../../../app/request-logger"));
    app.set("trust proxy", true);
    app.disable("x-powered-by");
    app.set("etag", false);
    app.use(router);

    server = app.listen(port, () => {
      console.log(`Test server listening at ${this.origin}`);
      done();
    });

    // The fetches and this server share one process, so a spec that blocks the
    // event loop for a few seconds (a page rendering, a build) lets the
    // server's 5s keep-alive timer expire while the client has a request
    // queued on that socket, which the client sees as ECONNRESET. With a long
    // timeout the client closes idle connections first.
    server.keepAliveTimeout = 65 * 1000;
    server.headersTimeout = 66 * 1000;

    server.on("error", (err) => {
      console.error("Error starting test server:", err);
      done.fail(err);
    });
  });

  // Add this beforeEach hook to define the fetch function
  beforeEach(function () {
    this.fetch = (input, options = {}) => {
      const url = new URL(input, this.origin);
      const originalProtocol = url.protocol.replace(/:$/, "");

      const requestOptions = { ...options };
      requestOptions.headers = { ...(options.headers || {}) };

      if (url.hostname !== "localhost") {
        requestOptions.headers["x-forwarded-host"] = url.hostname;
        url.hostname = "localhost";
      }

      requestOptions.headers["x-forwarded-proto"] =
        requestOptions.headers["x-forwarded-proto"] || originalProtocol;
      requestOptions.headers["X-Forwarded-Proto"] =
        requestOptions.headers["X-Forwarded-Proto"] || originalProtocol;

      // Now this.Cookie will be available from the current context
      if (this.Cookie) {
        requestOptions.headers.Cookie = this.Cookie;
      }

      url.protocol = "http:";
      url.port = port;

      const modifiedURL = url.toString();

      return fetch(modifiedURL, requestOptions);
    };

    this.checkBrokenLinks = (url = this.origin, options = {}) =>
      checkBrokenLinks(this.fetch, url, options);
  });

  afterAll(function () {
    server.close();
  });
};
