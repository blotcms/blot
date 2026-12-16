const TwoFactor = require("../two-factor");
const User = require("../../../models/user");
const client = require("../../../models/client");
const key = require("../../../models/user/key");
const otp = require("../../../models/user/totp/otp");
const express = require("express");

// A session as express-session gives one: regenerate swaps in an empty
// session, as a new session ID would
function fakeSession(req, fields) {
  const session = Object.assign({}, fields);
  Object.defineProperty(session, "regenerate", {
    value: function (callback) {
      req.session = fakeSession(req, {});
      callback();
    },
  });
  return session;
}

describe("two-factor authentication settings", function () {
  let uid;
  let counter = 0;
  let listener, origin;

  // The router in an app of its own, with what the dashboard puts in front
  // of it (the signed-in account and the session) read from headers, and
  // its views and messages answered as JSON
  beforeAll(function (done) {
    const app = express();
    app.use(express.json());
    app.use(function (req, res, next) {
      req.user = {
        uid: req.get("x-uid"),
        email: "two@example.com",
        hasPassword: req.get("x-no-password") === undefined,
      };
      req.session = fakeSession(req, JSON.parse(req.get("x-session") || "{}"));
      // a redirect carries no body, so the session goes back in a header
      const redirect = res.redirect.bind(res);
      res.redirect = function (...args) {
        res.set("x-session", JSON.stringify(req.session));
        return redirect(...args);
      };
      res.render = function (view, locals) {
        res.json({ view: view, locals: locals, session: req.session });
      };
      res.message = function (location, text) {
        res.json({ saved: location, text: text, session: req.session });
      };
      next();
    });
    app.use("/sites/account/two-factor", TwoFactor);
    app.use(function (err, req, res, next) {
      res.status(400).json({ error: { message: err.message } });
    });
    listener = app.listen(0, function () {
      origin = "http://localhost:" + listener.address().port;
      done();
    });
  });

  afterAll(function (done) {
    listener.close(done);
  });

  // Sends a request and resolves with what it did
  async function request(method, url, body, session, headers) {
    const res = await fetch(origin + "/sites/account/two-factor" + url, {
      method: method,
      redirect: "manual",
      headers: Object.assign(
        {
          "content-type": "application/json",
          "x-uid": uid,
          "x-session": JSON.stringify(session || {}),
        },
        headers
      ),
      body: method === "GET" ? undefined : JSON.stringify(body || {}),
    });

    if (res.status === 302)
      return {
        redirect: res.headers.get("location"),
        session: JSON.parse(res.headers.get("x-session") || "{}"),
      };

    const json = await res.json();
    json.session = json.session || {};
    return json;
  }

  async function wipe() {
    await User.totp.disable(uid);
    const used = await client.keys(key.totpUsedCode(uid, "*"));
    if (used.length) await client.del(used);
  }

  // Turns it on through the handlers, resolving with the secret and codes
  async function turnOn() {
    const begun = await request("POST", "/enable", { password: "right" });
    const stored = begun.session.pendingTotpSetup;
    const secret = User.totp.decryptSecret(stored.secret);
    const code = otp.generate(secret);
    const confirmed = await request(
      "POST",
      "/enable",
      { code },
      { pendingTotpSetup: stored }
    );
    return { secret, code, confirmed };
  }

  beforeEach(async function () {
    uid = "two_factor_account_" + ++counter + "_" + Date.now();
    spyOn(User, "checkPassword").and.callFake(
      async (id, password) => password === "right"
    );
    spyOn(User, "endSessions").and.callFake(async () => undefined);
    await wipe();
  });

  afterEach(wipe);

  describe("turning it on", function () {
    it("asks for the password before showing a secret", async function () {
      const wrong = await request("POST", "/enable", { password: "wrong" });

      expect(wrong.error.message).toMatch(/incorrect/);
      expect(wrong.session.pendingTotpSetup).toBeUndefined();

      const none = await request("POST", "/enable", {});
      expect(none.error).toBeDefined();
      expect(none.session.pendingTotpSetup).toBeUndefined();
    });

    it("keeps the pending secret encrypted in the session and does not turn it on yet", async function () {
      const begun = await request("POST", "/enable", { password: "right" });

      expect(begun.view).toBe("dashboard/account/two-factor-setup");

      const stored = begun.session.pendingTotpSetup.secret;
      const secret = User.totp.decryptSecret(stored);
      expect(stored).not.toContain(secret);
      expect(await User.totp.isEnabled(uid)).toBe(false);
    });

    it("does not turn on with a wrong code", async function () {
      const begun = await request("POST", "/enable", { password: "right" });
      const stored = begun.session.pendingTotpSetup;

      const result = await request(
        "POST",
        "/enable",
        { code: "000000" },
        { pendingTotpSetup: stored }
      );

      expect(result.error.message).toMatch(/not right/);
      expect(await User.totp.isEnabled(uid)).toBe(false);
    });

    it("does not turn on without a code", async function () {
      const begun = await request("POST", "/enable", { password: "right" });

      const result = await request(
        "POST",
        "/enable",
        { code: "" },
        { pendingTotpSetup: begun.session.pendingTotpSetup }
      );

      expect(result.error).toBeDefined();
      expect(await User.totp.isEnabled(uid)).toBe(false);
    });

    it("does not turn on with a code for a secret nobody was shown", async function () {
      const result = await request(
        "POST",
        "/enable",
        { code: otp.generate(otp.generateSecret()) },
        {}
      );

      expect(result.error).toBeDefined();
      expect(await User.totp.isEnabled(uid)).toBe(false);
    });

    it("does not turn on after the secret was shown more than ten minutes ago", async function () {
      const begun = await request("POST", "/enable", { password: "right" });
      const stored = begun.session.pendingTotpSetup;
      const secret = User.totp.decryptSecret(stored.secret);

      const result = await request(
        "POST",
        "/enable",
        { code: otp.generate(secret) },
        {
          pendingTotpSetup: {
            secret: stored.secret,
            createdAt: Date.now() - 11 * 60 * 1000,
          },
        }
      );

      expect(result.error.message).toMatch(/ten minutes/);
      expect(await User.totp.isEnabled(uid)).toBe(false);
    });

    it("turns on with a valid code, once, showing backup codes", async function () {
      const { code, confirmed } = await turnOn();

      expect(confirmed.view).toBe("dashboard/account/two-factor-backup-codes");
      expect(confirmed.locals.codes.length).toBe(10);
      expect(await User.totp.isEnabled(uid)).toBe(true);
      expect(confirmed.session.pendingTotpSetup).toBeUndefined();
      expect(User.endSessions).toHaveBeenCalledWith(uid, jasmine.any(Object));

      // The code that confirmed it can't then log in
      // (the same code, not a new one, which a 30 s boundary would make valid)
      expect(await User.totp.check(uid, code)).toBe(false);
    });

    it("stores the secret encrypted and the backup codes only as hashes", async function () {
      const { secret, confirmed } = await turnOn();

      const stored = await client.get(key.totpSecret(uid));
      expect(stored).not.toContain(secret);
      expect(Buffer.from(stored, "base64").toString("latin1")).not.toContain(
        secret
      );

      const hashes = await client.sMembers(key.totpBackupCodes(uid));
      expect(hashes.length).toBe(10);
      confirmed.locals.codes.forEach(function (code) {
        expect(hashes).not.toContain(code);
        expect(hashes).not.toContain(User.totp.canonical(code));
      });
    });
  });

  describe("once it is on", function () {
    it("never sends the secret or the codes back on its page", async function () {
      const { secret, confirmed } = await turnOn();

      const page = await request("GET", "/");

      expect(page.view).toBe("dashboard/account/two-factor");
      expect(page.locals.backupCodes).toBe(10);

      const text = JSON.stringify(page.locals);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(confirmed.locals.codes[0]);
    });

    it("does not show a new secret to set it up again", async function () {
      await turnOn();

      const result = await request("POST", "/enable", { password: "right" });

      expect(result.redirect).toBe("/sites/account/two-factor");
      expect(result.session.pendingTotpSetup).toBeUndefined();
    });

    it("keeps it on when turning it off is asked with the wrong password", async function () {
      await turnOn();

      const result = await request("POST", "/disable", { password: "wrong" });

      expect(result.error).toBeDefined();
      expect(await User.totp.isEnabled(uid)).toBe(true);
    });

    it("keeps it on when turning it off is asked without a password", async function () {
      await turnOn();

      const result = await request("POST", "/disable", {});

      expect(result.error).toBeDefined();
      expect(await User.totp.isEnabled(uid)).toBe(true);
    });

    it("turns off with the password, removing the secret and codes and ending other sessions", async function () {
      await turnOn();
      User.endSessions.calls.reset();

      const result = await request("POST", "/disable", { password: "right" });

      expect(result.saved).toBe("/sites/account/two-factor");
      expect(await User.totp.isEnabled(uid)).toBe(false);
      expect(await client.exists(key.totpBackupCodes(uid))).toBe(0);
      expect(User.endSessions).toHaveBeenCalledWith(uid, jasmine.any(Object));
    });

    it("makes new backup codes only with the password, and the old ones stop working", async function () {
      const { confirmed } = await turnOn();
      const old = confirmed.locals.codes[0];

      const refused = await request("POST", "/backup-codes", {
        password: "wrong",
      });
      expect(refused.error).toBeDefined();
      expect(await User.totp.check(uid, old)).toBe("backup");

      const fresh = await request("POST", "/backup-codes", {
        password: "right",
      });
      expect(fresh.locals.codes.length).toBe(10);

      // The one used above is gone; so is every old code not yet used
      expect(await User.totp.check(uid, old)).toBe(false);
      for (const unused of confirmed.locals.codes.slice(1))
        expect(await User.totp.check(uid, unused)).toBe(false);
      expect(await User.totp.check(uid, fresh.locals.codes[0])).toBe("backup");
    });

    it("does not let a backup code be used twice", async function () {
      const { confirmed } = await turnOn();
      const code = confirmed.locals.codes[2];

      expect(await User.totp.check(uid, code)).toBe("backup");
      expect(await User.totp.check(uid, code)).toBe(false);
    });
  });

  describe("turned off", function () {
    it("does not make backup codes or turn off", async function () {
      expect((await request("GET", "/disable")).redirect).toBe(
        "/sites/account/two-factor"
      );
      expect(
        (await request("POST", "/backup-codes", { password: "right" })).redirect
      ).toBe("/sites/account/two-factor");
    });

    it("sends an account without a password to set one first", async function () {
      const result = await request(
        "GET",
        "/enable",
        null,
        {},
        {
          "x-no-password": "1",
        }
      );

      expect(result.redirect).toBe("/sites/account/password/set");
    });
  });
});
