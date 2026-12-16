// A password change, two-factor change or new backup codes sign the account
// out of every other dashboard session (models/user/sessions), which
// load-user enforces on the next request
describe("dashboard sessions ended by the account", function () {
  const User = require("../../../models/user");
  const loadUser = require("../load-user");
  const Password = require("../../account/password");
  const authenticate = require("../../log-in/authenticate");

  let user;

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

  beforeEach(async function () {
    user = await User.create(
      "end-sessions-" + Date.now() + "@example.com",
      await User.hashPassword("password"),
      {},
      {}
    );
  });

  afterEach(async function () {
    if (user) await User.remove(user.uid);
  });

  it("signs out every session of a deleted account", async function () {
    const session = { uid: user.uid, authenticatedAt: Date.now() };
    const uid = user.uid;

    await User.endSessions(uid, { req: { session: session } });
    await User.remove(uid);
    user = null;

    const req = await load(session);
    expect(req.session.uid).toBeNull();
    expect(req.user).toBeNull();
    expect(
      await require("../../../models/client").exists(
        User.key.sessionsAfter(uid)
      )
    )
      .withContext("no key left behind")
      .toBe(0);
  });

  // Runs load-user for a session and resolves with the request once it has
  // signed the session in or out
  function load(session) {
    const req = { session: session, originalUrl: "/sites" };
    return new Promise(function (resolve, reject) {
      // A new account without a subscription is sent to pay, once signed in
      const res = { locals: {}, redirect: () => resolve(req) };
      loadUser(req, res, function (err) {
        // NOUSER sends the request to the log-in page
        if (err && err.message !== "NOUSER") return reject(err);
        resolve(req);
      });
    });
  }

  function signedIn(req) {
    return req.session.uid === user.uid && !!req.user;
  }

  // Sets a password from a reset email, which shares its save with a change,
  // and resolves with the session it carries on with
  function setPassword(session) {
    spyOn(User, "checkAccessToken").and.returnValue(Promise.resolve(user.uid));

    const req = {
      method: "POST",
      url: "/set",
      user: { uid: user.uid, hasPassword: true },
      body: { newPasswordA: "new-password", newPasswordB: "new-password" },
    };
    req.session = fakeSession(
      req,
      Object.assign({}, session, { passwordSetToken: "token" })
    );

    return new Promise(function (resolve, reject) {
      Password.handle(
        req,
        { message: () => resolve(req.session) },
        function (err) {
          reject(err || new Error("Password route did not respond"));
        }
      );
    });
  }

  it("records when a session signs in", async function () {
    const req = {};
    req.session = fakeSession(req, {});
    const before = Date.now();

    await authenticate(req, { cookie: () => {} }, user);

    expect(req.session.uid).toBe(user.uid);
    expect(req.session.authenticatedAt).not.toBeLessThan(before);
  });

  it("signs out the other sessions after a password change and keeps this one", async function () {
    const current = { uid: user.uid, authenticatedAt: Date.now() - 1000 };
    const other = { uid: user.uid, authenticatedAt: Date.now() - 1000 };

    expect(signedIn(await load(other))).toBe(true);

    expect(signedIn(await load(await setPassword(current)))).toBe(true);

    const ended = await load(other);
    expect(signedIn(ended)).toBe(false);
    expect(ended.session.uid).toBeNull();
    expect(ended.user).toBeNull();
  });

  it("refuses an ended session saved again by a request in flight", async function () {
    const other = { uid: user.uid, authenticatedAt: Date.now() - 1000 };

    await User.endSessions(user.uid);

    // A request which started before still saves the session as it was
    expect(signedIn(await load(Object.assign({}, other)))).toBe(false);
  });

  it("keeps a session from before sign-ins were recorded until the first end", async function () {
    expect(signedIn(await load({ uid: user.uid }))).toBe(true);

    await User.endSessions(user.uid, { req: { session: {} } });

    expect(signedIn(await load({ uid: user.uid }))).toBe(false);
  });

  it("serves the end time from the cache only until it changes", async function () {
    const session = { uid: user.uid, authenticatedAt: Date.now() - 1000 };

    // Read twice through the shared client, which caches the key
    expect(await User.sessionEnded(session)).toBe(false);
    expect(await User.sessionEnded(session)).toBe(false);

    // Written by another client, as another container would
    const other = require("../../../models/redis")({ clientSideCache: false });
    await other.connect();
    try {
      await other.set(User.key.sessionsAfter(user.uid), String(Date.now()));
    } finally {
      await other.quit();
    }

    // Redis pushes the invalidation; wait for it to arrive
    for (let i = 0; i < 50 && !(await User.sessionEnded(session)); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await User.sessionEnded(session)).toBe(true);
  });
});
