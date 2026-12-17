describe("dropbox authenticate", function () {
  const http = require("http");
  const express = require("express");
  const site = require("../routes/site");

  let server;

  beforeEach(async function () {
    const app = express();
    app.use("/clients/dropbox", site);
    await new Promise((resolve) => {
      server = app.listen(0, resolve);
    });
  });

  afterEach(async function () {
    await new Promise((resolve) => server.close(resolve));
  });

  function get(path, headers) {
    return new Promise((resolve, reject) => {
      http
        .get({ port: server.address().port, path, headers }, (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        })
        .on("error", reject);
    });
  }

  it("sends people to their sites with a note once the cookie has expired", async function () {
    const res = await get("/clients/dropbox/authenticate?code=abc");

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/sites?connection=expired");
  });

  it("passes the sign in on to the site named by the cookie", async function () {
    const res = await get("/clients/dropbox/authenticate?code=abc", {
      Cookie: "blogToAuthenticate=example",
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain(
      "/sites/example/client/dropbox/authenticate?"
    );
  });

  it("passes the state on to the site", async function () {
    const res = await get(
      "/clients/dropbox/authenticate?code=abc&state=s%26t",
      { Cookie: "blogToAuthenticate=example" }
    );

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      "/sites/example/client/dropbox/authenticate?code=abc&state=s%26t"
    );
  });
});
