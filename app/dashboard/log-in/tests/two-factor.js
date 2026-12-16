const User = require("../../../models/user");
const checkPassword = require("../checkPassword");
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

// Runs a log-in middleware and resolves with where it redirected, or the
// error it passed on
function run(middleware, req) {
  req.session = fakeSession(req, req.session);
  req.query = req.query || {};
  req.body = req.body || {};

  return new Promise(function (resolve, reject) {
    const res = {
      cookie: function () {},
      redirect: function (location) {
        resolve({ redirect: location, session: req.session });
      },
    };

    middleware(req, res, function (err) {
      if (err) return resolve({ error: err, session: req.session });
      reject(new Error("The middleware did not respond"));
    });
  });
}

describe("log in with two-factor authentication", function () {
  const user = { uid: "user_2fa", isDisabled: false, blogs: [] };

  beforeEach(function () {
    spyOn(User.totp, "isEnabled").and.returnValue(Promise.resolve(true));
  });

  it("asks for a code after the right password", async function () {
    spyOn(User, "checkPassword").and.returnValue(Promise.resolve(true));

    const result = await run(checkPassword, {
      user: user,
      body: { password: "right", then: "/sites/account" },
      session: { uid: "someone-else" },
    });

    expect(result.redirect).toBe("/sites/log-in/two-factor");
    expect(result.session.uid).toBeUndefined();
    expect(result.session.pendingTotp.uid).toBe(user.uid);
    expect(result.session.pendingTotp.then).toBe("/sites/account");
  });

  it("asks for a code after a one-time link", async function () {
    spyOn(User, "checkAccessToken").and.returnValue(Promise.resolve(user.uid));
    spyOn(User, "getById").and.returnValue(
      Promise.resolve(Object.assign({}, user))
    );

    const result = await run(checkToken, {
      query: { token: "token", then: "/sites/account/password/set" },
    });

    expect(result.redirect).toBe("/sites/log-in/two-factor");
    expect(result.session.uid).toBeUndefined();
    expect(result.session.passwordSetToken).toBeUndefined();
    expect(result.session.pendingTotp.then).toBe("/sites/account/password/set");
  });

  it("logs in with the right code", async function () {
    spyOn(User.totp, "check").and.returnValue(Promise.resolve("app"));
    spyOn(User, "getById").and.returnValue(
      Promise.resolve(Object.assign({}, user))
    );

    const result = await run(checkTotp, {
      body: { code: "123456" },
      session: {
        pendingTotp: { uid: user.uid, then: "/sites", createdAt: Date.now() },
      },
    });

    expect(result.redirect).toBe("/sites");
    expect(result.session.uid).toBe(user.uid);
    expect(result.session.pendingTotp).toBeUndefined();
  });

  it("does not log in with a wrong code", async function () {
    spyOn(User.totp, "check").and.returnValue(Promise.resolve(false));

    const result = await run(checkTotp, {
      body: { code: "000000" },
      session: {
        pendingTotp: { uid: user.uid, then: "/sites", createdAt: Date.now() },
      },
    });

    expect(result.error.code).toBe("BADTOTPCODE");
    expect(result.session.uid).toBeUndefined();
  });

  it("starts again after ten minutes", async function () {
    spyOn(User.totp, "check").and.returnValue(Promise.resolve("app"));

    const result = await run(checkTotp, {
      body: { code: "123456" },
      session: {
        pendingTotp: {
          uid: user.uid,
          then: "/sites",
          createdAt: Date.now() - 11 * 60 * 1000,
        },
      },
    });

    expect(result.redirect).toBe("/sites/log-in");
    expect(result.session.uid).toBeUndefined();
    expect(User.totp.check).not.toHaveBeenCalled();
  });
});
