const Password = require("../password");
const User = require("../../../models/user");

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

function request(hasPassword, token, method) {
  return new Promise(function (resolve, reject) {
    const req = {
      method: method || "POST",
      url: "/set",
      // The dashboard user has been extended: only hasPassword remains.
      user: { uid: "password-route-user", hasPassword: hasPassword },
      body: { newPasswordA: "new-password", newPasswordB: "new-password" },
    };
    req.session = fakeSession(req, token ? { passwordSetToken: token } : {});
    const res = {
      redirect: function (location) {
        resolve({ redirect: location });
      },
      message: function (location) {
        resolve({ saved: location });
      },
      render: function (view) {
        resolve({ view: view });
      },
    };
    Password.handle(req, res, function (err) {
      if (err) return resolve({ error: err });
      reject(new Error("Password route did not respond"));
    });
  });
}

describe("password setting authorization", function () {
  beforeEach(function () {
    spyOn(User, "hashPassword").and.returnValue(
      Promise.resolve("hashed-password")
    );
    spyOn(User, "set").and.callFake(async () => undefined);
    spyOn(User, "endSessions").and.callFake(async () => undefined);
    spyOn(User, "checkAccessToken").and.returnValue(
      Promise.resolve("password-route-user")
    );
  });

  it("blocks existing-password accounts without a reset token on GET and POST", async function () {
    expect((await request(true, null, "GET")).redirect).toEqual("/");
    expect((await request(true)).redirect).toEqual("/");
    expect(User.hashPassword).not.toHaveBeenCalled();
    expect(User.set).not.toHaveBeenCalled();
  });

  it("allows a passwordless account to set its first password", async function () {
    expect((await request(false)).saved).toEqual("/sites");
    expect(User.checkAccessToken).not.toHaveBeenCalled();
    expect(User.set).toHaveBeenCalledWith("password-route-user", {
      passwordHash: "hashed-password",
    });
    expect(User.endSessions).toHaveBeenCalledWith("password-route-user", {
      req: jasmine.any(Object),
    });
  });

  it("allows a valid token for this account", async function () {
    expect((await request(true, "valid-token")).saved).toEqual("/sites");
    expect(User.checkAccessToken).toHaveBeenCalledWith("valid-token");
  });

  it("rejects expired or consumed tokens", async function () {
    User.checkAccessToken.and.callFake(() =>
      Promise.reject(new Error("Invalid access token"))
    );
    expect((await request(true, "expired-token")).error.message).toEqual(
      "Invalid access token"
    );
    expect(User.set).not.toHaveBeenCalled();
  });

  it("rejects a token belonging to a different account", async function () {
    User.checkAccessToken.and.returnValue(Promise.resolve("another-user"));
    expect((await request(true, "other-token")).error.message).toEqual(
      "Your token was invalid."
    );
    expect(User.set).not.toHaveBeenCalled();
  });

  it("rejects a new password that exceeds the bcrypt byte limit", async function () {
    const { MAX_PASSWORD_LENGTH } = require("../../../models/user/auth-limits");
    const tooLong = "a".repeat(MAX_PASSWORD_LENGTH + 1);
    const req = {
      method: "POST",
      url: "/set",
      user: { uid: "password-route-user", hasPassword: false },
      body: { newPasswordA: tooLong, newPasswordB: tooLong },
    };
    req.session = fakeSession(req, {});
    const result = await new Promise(function (resolve, reject) {
      Password.handle(
        req,
        {
          redirect: function (location) {
            resolve({ redirect: location });
          },
          message: function (location) {
            resolve({ saved: location });
          },
          render: function (view) {
            resolve({ view: view });
          },
        },
        function (err) {
          if (err) return resolve({ error: err });
          reject(new Error("Password route did not respond"));
        }
      );
    });

    expect(result.error.message).toEqual("Your new password is too long.");
    expect(User.hashPassword).not.toHaveBeenCalled();
  });
});
