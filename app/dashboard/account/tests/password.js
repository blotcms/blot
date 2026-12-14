var Password = require("../password");
var User = require("models/user");

function request(hasPassword, token, method) {
  return new Promise(function (resolve, reject) {
    var req = {
      method: method || "POST",
      url: "/set",
      // The dashboard user has been extended: only hasPassword remains.
      user: { uid: "password-route-user", hasPassword: hasPassword },
      session: token ? { passwordSetToken: token } : {},
      body: { newPasswordA: "new-password", newPasswordB: "new-password" },
    };
    var res = {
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

  it("signs out the account's other sessions and keeps this one", async function () {
    var client = require("models/client");
    var uid = "password-route-user";
    var keys = ["sess:password-this", "sess:password-other"];

    try {
      await client.set(keys[0], "{}");
      await client.set(keys[1], "{}");
      await User.addSession(uid, "password-this");
      await User.addSession(uid, "password-other");

      var result = await new Promise(function (resolve, reject) {
        Password.handle(
          {
            method: "POST",
            // A password set from a reset email, which goes through the
            // same save as a change
            url: "/set",
            sessionID: "password-this",
            user: { uid: uid, hasPassword: true },
            session: { passwordSetToken: "valid-token" },
            body: {
              newPasswordA: "new-password",
              newPasswordB: "new-password",
            },
          },
          {
            message: function (location) {
              resolve({ saved: location });
            },
          },
          function (err) {
            reject(err || new Error("Password route did not respond"));
          }
        );
      });

      expect(result.saved).toEqual("/sites");
      expect(await client.exists(keys[0])).toBe(1);
      expect(await client.exists(keys[1])).toBe(0);
    } finally {
      await client.del(keys.concat(User.key.sessions(uid)));
    }
  });

  it("rejects a new password that exceeds the bcrypt byte limit", async function () {
    var { MAX_PASSWORD_LENGTH } = require("models/user/auth-limits");
    var tooLong = "a".repeat(MAX_PASSWORD_LENGTH + 1);
    var req = {
      method: "POST",
      url: "/set",
      user: { uid: "password-route-user", hasPassword: false },
      session: {},
      body: { newPasswordA: tooLong, newPasswordB: tooLong },
    };
    var result = await new Promise(function (resolve, reject) {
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
