// A versioned documentation URL is cached for a year only when its version
// is the file this process serves: during a deploy the CDN can fetch a new
// URL from the unit still serving the previous file, which redirects it
describe("cdn serving versioned documentation files", function () {
  const Express = require("express");
  const fs = require("fs-extra");
  const { join } = require("path");
  const fetch = require("node-fetch");
  const config = require("config");
  const cdnURL = require("documentation/tools/cdn-url-helper");

  const name = "/cdn-version-spec-" + Date.now() + ".js";
  const file = join(config.views_directory, name);
  let server, origin, version;

  beforeAll(async function () {
    await fs.outputFile(file, "console.log('current');");
    version = cdnURL.versionOf(config.views_directory, name);
  });

  afterAll(async function () {
    await fs.remove(file);
  });

  beforeEach(function (done) {
    const app = Express();
    app.use(require("cdn"));
    server = app.listen(0, function () {
      origin = "http://127.0.0.1:" + server.address().port;
      done();
    });
  });

  afterEach(function (done) {
    server.close(done);
  });

  it("caches the file for a year under its own version", async function () {
    const res = await fetch(origin + "/documentation/v-" + version + name);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("console.log('current');");
    expect(res.headers.get("cache-control")).toContain("immutable");
  });

  it("redirects another version to its own, uncached", async function () {
    const res = await fetch(
      origin + "/documentation/v-0000abcd" + name + "?x=1",
      {
        redirect: "manual",
      }
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(new URL(res.headers.get("location"), origin).pathname).toBe(
      "/documentation/v-" + version + name
    );
    expect(res.headers.get("location")).toContain("?x=1");
  });

  it("answers a file it doesn't have with a 404", async function () {
    const res = await fetch(
      origin + "/documentation/v-0000abcd/no-such-file.js"
    );

    expect(res.status).toBe(404);
  });
});
