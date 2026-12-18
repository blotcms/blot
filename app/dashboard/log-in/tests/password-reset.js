const User = require("../../../models/user");
const Email = require("../../../helper/email");
const client = require("../../../models/client");
const key = require("../../../models/user/key");
const checkReset = require("../checkReset");
const requestReset = require("../requestReset");
const checkToken = require("../checkToken");
const checkTotp = require("../checkTotp");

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

// Runs a log-in middleware and resolves with what it did: a redirect, a
// rendered view or the error it passed on
function run(middleware, req) {
  req.session = fakeSession(req, req.session);
  req.query = req.query || {};
  req.body = req.body || {};
  // An address of its own, so the reset rate limit never adds up across specs
  req.ip = req.ip || "10.1." + random(256) + "." + random(256);

  return new Promise(function (resolve, reject) {
    const res = {
      locals: {},
      cookie: function () {},
      redirect: function (location) {
        resolve({ redirect: location, session: req.session, res: res });
      },
      render: function (view) {
        resolve({ view: view, session: req.session, res: res });
      },
    };

    middleware(req, res, function (err) {
      if (err) return resolve({ error: err, session: req.session, res: res });
      resolve({ next: true, session: req.session, res: res, req: req });
    });
  });
}

function random(n) {
  return Math.floor(Math.random() * n);
}

describe("password reset", function () {
  const alice = { uid: "reset_alice", isDisabled: false, blogs: [] };
  const bob = { uid: "reset_bob", isDisabled: false, blogs: [] };
  const tokens = [];

  async function issue(uid, expires) {
    const token = await User.generateAccessToken({ uid, expires });
    tokens.push(token);
    return token;
  }

  beforeEach(function () {
    spyOn(Email, "SET_PASSWORD").and.callFake(async () => undefined);
    spyOn(User, "getById").and.callFake(async function (uid) {
      return Object.assign({}, uid === alice.uid ? alice : bob);
    });
  });

  afterEach(async function () {
    while (tokens.length) await client.del(key.accessToken(tokens.pop()));
  });

  describe("asking for the email", function () {
    let email;

    beforeEach(function () {
      // An email of its own, so the reset rate limit never adds up across specs
      email = "alice" + Date.now() + random(1e9) + "@example.com";
      spyOn(User, "getByEmail").and.callFake(async (address) =>
        address.trim().toLowerCase() === email
          ? Object.assign({ email: email, passwordHash: "hash" }, alice)
          : null
      );
    });

    // The reset form, as the router runs it
    function ask(address) {
      return run(requestReset, { body: { email: address, reset: "" } });
    }

    it("emails a link with a token for this account", async function () {
      const result = await ask(email);

      expect(result.view).toBe("dashboard/log-in/reset");
      expect(result.res.locals.sent).toBe(true);
      expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(1);

      const args = Email.SET_PASSWORD.calls.mostRecent().args;
      expect(args[0]).toBe(alice.uid);

      const url = new URL(args[1].url);
      expect(url.pathname).toBe("/sites/log-in");
      expect(url.searchParams.get("then")).toBe("/sites/account/password/set");

      const token = url.searchParams.get("token");
      tokens.push(token);
      expect(await client.get(key.accessToken(token))).toBe(alice.uid);
    });

    it("expires the token after a day", async function () {
      await ask(email);
      const token = new URL(
        Email.SET_PASSWORD.calls.mostRecent().args[1].url
      ).searchParams.get("token");
      tokens.push(token);

      const ttl = await client.ttl(key.accessToken(token));
      expect(ttl).toBeGreaterThan(86000);
      expect(ttl).toBeLessThanOrEqual(86400);
    });

    it("does not email anyone for an email that is not an account", async function () {
      const result = await ask("nobody" + random(1e9) + "@example.com");

      expect(result.error).toBeUndefined();
      expect(result.view).toBe("dashboard/log-in/reset");
      expect(Email.SET_PASSWORD).not.toHaveBeenCalled();
    });

    it("answers the same for an unknown email as for a known one", async function () {
      const known = await ask(email);
      const unknown = await ask("nobody" + random(1e9) + "@example.com");

      tokens.push(
        new URL(
          Email.SET_PASSWORD.calls.mostRecent().args[1].url
        ).searchParams.get("token")
      );

      expect(unknown.error).toBe(known.error);
      expect(unknown.redirect).toBe(known.redirect);
      expect(unknown.view).toBe(known.view);
      expect(Object.keys(unknown.res.locals).sort()).toEqual(
        Object.keys(known.res.locals).sort()
      );
      for (const name of ["sent", "requested", "hasPassword", "validemail"])
        expect(unknown.res.locals[name]).toBe(known.res.locals[name]);
      expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(1);
    });

    describe("on the log-in form", function () {
      function logIn(user, body) {
        return run(checkReset, {
          user: Object.assign({ passwordHash: "hash" }, user),
          body: Object.assign({ email: email }, body),
        });
      }

      it("does not email an account with a password that only logs in", async function () {
        const result = await logIn(alice, {});

        expect(result.next).toBe(true);
        expect(Email.SET_PASSWORD).not.toHaveBeenCalled();
      });

      it("leaves reset requests to the reset form", async function () {
        const result = await logIn(alice, { reset: "" });

        expect(result.next).toBe(true);
        expect(Email.SET_PASSWORD).not.toHaveBeenCalled();
      });

      it("emails an account without a password even without the button", async function () {
        const result = await logIn({ uid: alice.uid, passwordHash: "" }, {});

        expect(result.res.locals.sent).toBe(true);
        expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(1);
        tokens.push(
          new URL(
            Email.SET_PASSWORD.calls.mostRecent().args[1].url
          ).searchParams.get("token")
        );
      });
    });
  });

  describe("using the link", function () {
    async function open(token, then) {
      const result = await run(checkToken, {
        query: { token: token, then: then || "/sites/account/password/set" },
      });
      if (result.session.passwordSetToken)
        tokens.push(result.session.passwordSetToken);
      return result;
    }

    it("logs in as the account it was issued for and allows setting the password", async function () {
      const token = await issue(alice.uid);
      const result = await open(token);

      expect(result.redirect).toBe("/sites/account/password/set");
      expect(result.session.uid).toBe(alice.uid);

      // The password page needs a second token, for the same account
      const setToken = result.session.passwordSetToken;
      expect(await client.get(key.accessToken(setToken))).toBe(alice.uid);
      expect(setToken).not.toBe(token);
    });

    it("is bound to its own account, not another", async function () {
      const aliceToken = await issue(alice.uid);
      const bobToken = await issue(bob.uid);

      expect((await open(aliceToken)).session.uid).toBe(alice.uid);
      expect((await open(bobToken)).session.uid).toBe(bob.uid);
    });

    it("works once only", async function () {
      const token = await issue(alice.uid);

      expect((await open(token)).session.uid).toBe(alice.uid);

      const again = await open(token);
      expect(again.error.code).toBe("BADTOKEN");
      expect(again.session.uid).toBeUndefined();
      expect(again.session.passwordSetToken).toBeUndefined();
    });

    it("does not work after it expires", async function () {
      const token = await issue(alice.uid);
      await client.pExpireAt(key.accessToken(token), Date.now() - 1);

      const result = await open(token);
      expect(result.error.code).toBe("BADTOKEN");
      expect(result.session.uid).toBeUndefined();
    });

    it("does not work when guessed", async function () {
      const result = await open("0".repeat(32));

      expect(result.error.code).toBe("BADTOKEN");
      expect(result.session.uid).toBeUndefined();
    });

    it("does not log in an account that no longer exists", async function () {
      User.getById.and.callFake(async () => null);
      const token = await issue("reset_gone");

      const result = await open(token);
      expect(result.error.code).toBe("NOUSER");
      expect(result.session.uid).toBeUndefined();
    });

    it("leads only to the password page or the dashboard", async function () {
      const token = await issue(alice.uid);
      const result = await open(token, "https://evil.example/");

      expect(result.redirect).toBe("/sites");
      expect(result.session.passwordSetToken).toBeUndefined();
    });
  });

  describe("for an account with two-factor authentication", function () {
    beforeEach(function () {
      spyOn(User.totp, "isEnabled").and.returnValue(Promise.resolve(true));
    });

    it("does not log in or allow setting a password until the code is given", async function () {
      const token = await issue(alice.uid);
      const result = await run(checkToken, {
        query: { token: token, then: "/sites/account/password/set" },
      });

      expect(result.redirect).toBe("/sites/log-in/two-factor");
      expect(result.session.uid).toBeUndefined();
      expect(result.session.passwordSetToken).toBeUndefined();
    });

    it("allows setting the password once the code is right", async function () {
      spyOn(User.totp, "check").and.returnValue(Promise.resolve("app"));

      const result = await run(checkTotp, {
        body: { code: "123456" },
        session: {
          pendingTotp: {
            uid: alice.uid,
            then: "/sites/account/password/set",
            createdAt: Date.now(),
          },
        },
      });

      expect(result.redirect).toBe("/sites/account/password/set");
      expect(result.session.uid).toBe(alice.uid);

      tokens.push(result.session.passwordSetToken);
      expect(
        await client.get(key.accessToken(result.session.passwordSetToken))
      ).toBe(alice.uid);
    });

    it("does not allow setting the password with a wrong code", async function () {
      spyOn(User.totp, "check").and.returnValue(Promise.resolve(false));

      const result = await run(checkTotp, {
        body: { code: "000000" },
        session: {
          pendingTotp: {
            uid: alice.uid,
            then: "/sites/account/password/set",
            createdAt: Date.now(),
          },
        },
      });

      expect(result.error.code).toBe("BADTOTPCODE");
      expect(result.session.uid).toBeUndefined();
      expect(result.session.passwordSetToken).toBeUndefined();
    });
  });
});
