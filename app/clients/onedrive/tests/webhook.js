describe("onedrive webhook", function () {
  const http = require("http");
  const express = require("express");
  const config = require("config");
  const database = require("clients/onedrive/database");
  const site = require("clients/onedrive/routes/site");
  const { followUps } = site;

  let originalConfig;
  let server;
  let runs;

  beforeEach(async function () {
    originalConfig = config.onedrive;
    config.onedrive = Object.assign({}, originalConfig, {
      webhook_secret: "the-secret",
    });

    runs = [];
    spyOn(database, "accountForSubscription").and.callFake(async (id) =>
      id === "sub-a" ? "account-a" : null
    );
    spyOn(database, "listBlogs").and.callFake(async (accountID) =>
      accountID === "account-a" ? ["blog_1", "blog_2"] : []
    );
    spyOn(followUps, "run").and.callFake(async (blogID) => {
      runs.push(blogID);
    });

    const app = express();
    app.use("/clients/onedrive", site);
    await new Promise((resolve) => {
      server = app.listen(0, resolve);
    });
  });

  afterEach(async function () {
    config.onedrive = originalConfig;
    await new Promise((resolve) => server.close(resolve));
  });

  function post(path, body) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          port: server.address().port,
          path,
          method: "POST",
          headers: { "Content-Type": "application/json" },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve({ res, text }));
        }
      );
      req.on("error", reject);
      req.end(body === undefined ? "" : JSON.stringify(body));
    });
  }

  it("echoes the validation token as plain text", async function () {
    const { res, text } = await post(
      "/clients/onedrive/webhook?validationToken=abc%20123"
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(text).toBe("abc 123");
    expect(runs).toEqual([]);
  });

  it("answers 202 and syncs every site on the account for a matching notification", async function () {
    const { res } = await post("/clients/onedrive/webhook", {
      value: [{ subscriptionId: "sub-a", clientState: "the-secret" }],
    });
    expect(res.statusCode).toBe(202);

    await site.handleNotifications([
      { subscriptionId: "sub-a", clientState: "the-secret" },
    ]);
    expect(runs.sort()).toEqual(
      ["blog_1", "blog_2", "blog_1", "blog_2"].sort()
    );
  });

  it("syncs an account once for several notifications", async function () {
    await site.handleNotifications([
      { subscriptionId: "sub-a", clientState: "the-secret" },
      { subscriptionId: "sub-a", clientState: "the-secret" },
    ]);
    expect(runs.sort()).toEqual(["blog_1", "blog_2"]);
  });

  it("ignores a notification with the wrong clientState", async function () {
    spyOn(console, "error");
    await site.handleNotifications([
      { subscriptionId: "sub-a", clientState: "not-the-secret" },
      { subscriptionId: "sub-a" },
    ]);
    expect(runs).toEqual([]);
    expect(database.accountForSubscription).not.toHaveBeenCalled();
  });

  it("ignores a subscription no account has", async function () {
    await site.handleNotifications([
      { subscriptionId: "sub-gone", clientState: "the-secret" },
    ]);
    expect(runs).toEqual([]);
  });

  it("keeps going when one site's sync fails", async function () {
    spyOn(console, "error");
    followUps.run.and.callFake(async (blogID) => {
      runs.push(blogID);
      if (blogID === "blog_1") throw new Error("down");
    });
    await site.handleNotifications([
      { subscriptionId: "sub-a", clientState: "the-secret" },
    ]);
    expect(runs.sort()).toEqual(["blog_1", "blog_2"]);
  });
});
