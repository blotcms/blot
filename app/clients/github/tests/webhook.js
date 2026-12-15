describe("github webhook", function () {
  const crypto = require("crypto");
  const express = require("express");
  const fetch = require("node-fetch");
  const config = require("config");
  const site = require("clients/github/routes/site");
  const events = require("clients/github/events");

  const SECRET = "webhook-secret-for-specs";

  let server, url, original, originalLimit;

  beforeEach(function (done) {
    original = config.github.webhook_secret;
    originalLimit = site.settings.maxBodyBytes;
    config.github.webhook_secret = SECRET;

    const app = express();
    app.use("/clients/github", site);
    server = app.listen(0, function () {
      url =
        "http://127.0.0.1:" + server.address().port + "/clients/github/webhook";
      done();
    });
  });

  afterEach(function (done) {
    config.github.webhook_secret = original;
    site.settings.maxBodyBytes = originalLimit;
    server.close(done);
  });

  function sign(body, secret = SECRET) {
    return (
      "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex")
    );
  }

  function post(body, headers) {
    return fetch(url, {
      method: "POST",
      body,
      headers: Object.assign(
        {
          "Content-Type": "application/json",
          "X-GitHub-Event": "push",
          "X-GitHub-Delivery": "delivery-1",
        },
        headers
      ),
    });
  }

  it("answers a signed delivery and hands it on", async function () {
    spyOn(events, "dispatch").and.returnValue(Promise.resolve());
    const payload = { ref: "refs/heads/main", repository: { id: 1 } };
    const body = JSON.stringify(payload);

    const res = await post(body, { "X-Hub-Signature-256": sign(body) });

    expect(res.status).toBe(200);
    expect(events.dispatch).toHaveBeenCalledWith({
      event: "push",
      delivery: "delivery-1",
      payload,
    });
  });

  it("refuses a delivery with no signature", async function () {
    spyOn(events, "dispatch");
    const res = await post("{}");
    expect(res.status).toBe(401);
    expect(events.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a delivery signed with another secret", async function () {
    spyOn(events, "dispatch");
    const body = "{}";
    const res = await post(body, {
      "X-Hub-Signature-256": sign(body, "another-secret"),
    });
    expect(res.status).toBe(401);
    expect(events.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a signature of the wrong length or form", async function () {
    spyOn(events, "dispatch");
    const body = "{}";

    for (const signature of [
      sign(body).slice(0, -2),
      sign(body).replace("sha256=", "sha1="),
      "sha256=nothex",
    ]) {
      const res = await post(body, { "X-Hub-Signature-256": signature });
      expect(res.status).toBe(401);
    }

    expect(events.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a signed body that isn't JSON", async function () {
    spyOn(events, "dispatch");
    const body = "{not json";
    const res = await post(body, { "X-Hub-Signature-256": sign(body) });
    expect(res.status).toBe(400);
    expect(events.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a body over the limit", async function () {
    spyOn(events, "dispatch");
    site.settings.maxBodyBytes = 10;
    const body = JSON.stringify({ padding: "x".repeat(100) });
    const res = await post(body, { "X-Hub-Signature-256": sign(body) });
    expect(res.status).toBe(413);
    expect(events.dispatch).not.toHaveBeenCalled();
  });

  it("answers a ping", async function () {
    const body = JSON.stringify({ zen: "Keep it logically awesome." });
    const res = await post(body, {
      "X-GitHub-Event": "ping",
      "X-Hub-Signature-256": sign(body),
    });
    expect(res.status).toBe(200);
  });

  describe("dispatch", function () {
    it("calls the event's handler", async function () {
      spyOn(events.handlers, "push").and.returnValue(Promise.resolve());
      await events.dispatch({
        event: "push",
        delivery: "d",
        payload: { ref: "x" },
      });
      expect(events.handlers.push).toHaveBeenCalledWith(
        { ref: "x" },
        { delivery: "d" }
      );
    });

    it("never rejects when a handler fails", async function () {
      spyOn(events.handlers, "repository").and.callFake(async function () {
        throw new Error("boom");
      });
      spyOn(console, "error");
      await events.dispatch({
        event: "repository",
        delivery: "d",
        payload: {},
      });
      expect(console.error).toHaveBeenCalled();
    });

    it("ignores events it has no handler for", async function () {
      await events.dispatch({ event: "star", delivery: "d", payload: {} });
    });
  });
});
