describe("account password attempt limit", function () {
  const express = require("express");
  const fetch = require("node-fetch");
  const User = require("../../../../models/user");
  const passwordLimit = require("../passwordLimit");
  const checkPassword = require("../checkPassword");

  let listener, origin;

  beforeAll(function (done) {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => {
      req.user = { uid: req.get("x-uid") };
      next();
    });
    app.post("/", passwordLimit, checkPassword, (req, res) => res.send("OK"));
    app.use((err, req, res, next) => res.status(400).send(err.message));
    listener = app.listen(0, function () {
      origin = "http://localhost:" + listener.address().port;
      done();
    });
  });

  afterAll(function (done) {
    listener.close(done);
  });

  beforeEach(function () {
    spyOn(User, "checkPassword").and.callFake(
      async (uid, password) => password === "right"
    );
  });

  const attempt = (uid, password) =>
    fetch(origin + "/", {
      method: "POST",
      headers: {
        "x-uid": uid,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "password=" + password,
    }).then((res) => res.text());

  it("stops checking an account's password after ten wrong ones", async function () {
    const uid = "limit-wrong-" + Date.now();

    for (let i = 0; i < 10; i++)
      expect(await attempt(uid, "wrong")).toBe(
        "Your existing password is incorrect."
      );

    expect(await attempt(uid, "right")).toMatch(/Too many incorrect passwords/);
    expect(User.checkPassword).toHaveBeenCalledTimes(10);

    // Another account is unaffected
    expect(await attempt(uid + "-other", "right")).toBe("OK");
  });

  it("does not count the right password", async function () {
    const uid = "limit-right-" + Date.now();

    for (let i = 0; i < 15; i++) expect(await attempt(uid, "right")).toBe("OK");

    expect(await attempt(uid, "wrong")).toBe(
      "Your existing password is incorrect."
    );
  });
});
