// A blog on a subdomain can set a session cookie for blot.im, so a session ID
// planted before log-in must not be the one that ends up signed in
describe("log in on a new session ID", function () {
  const express = require("express");
  const session = require("express-session");
  const User = require("../../../models/user");
  const logIn = require("..");
  const Password = require("../../account/password");
  const message = require("../../util/message");

  global.test.user();

  const HTTPS = { "X-Forwarded-Proto": "https" };

  let server, origin, store;

  beforeAll(function (done) {
    store = new session.MemoryStore();

    const app = express();

    // Secure cookies, as in production, over plain HTTP: the requests say
    // they came through an HTTPS proxy
    app.set("trust proxy", true);
    app.use(express.urlencoded({ extended: false }));
    app.use(
      session({
        secret: "session-fixation-spec",
        resave: false,
        saveUninitialized: false,
        proxy: true,
        name: "__Host-sid",
        cookie: { httpOnly: true, secure: true, sameSite: true },
        store,
      })
    );
    app.use(message.middleware);

    // A session started while signed out, as a transfer link or a sign-up
    // link with a template does, or as someone planting a session would
    app.get("/plant", function (req, res) {
      req.session.transferToken = "transfer-token";
      req.session.signupTemplate = { slug: "blog", name: "Blog" };
      req.session.planted = true;
      res.send("ok");
    });

    app.get("/session", function (req, res) {
      res.json(Object.assign({}, req.session));
    });

    app.use("/sites/log-in", logIn);

    app.use(
      "/sites/account/password",
      function (req, res, next) {
        if (!req.session.uid) return res.status(403).send("signed out");
        req.user = { uid: req.session.uid, hasPassword: false };
        next();
      },
      Password
    );

    server = app.listen(0, function () {
      origin = "http://localhost:" + server.address().port;
      done();
    });
  });

  afterAll(function (done) {
    server.close(done);
  });

  // The session cookie a response set, or undefined
  function sessionCookie(res) {
    const raw = res.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("__Host-sid="));
    return raw && raw.split(";")[0];
  }

  function sessionID(cookie) {
    const value = decodeURIComponent(cookie.slice("__Host-sid=".length));
    return value.slice(2, value.lastIndexOf("."));
  }

  function request(path, cookie, body) {
    const options = {
      redirect: "manual",
      headers: { Cookie: cookie, ...HTTPS },
    };
    if (body) {
      options.method = "POST";
      options.headers["Content-Type"] = "application/x-www-form-urlencoded";
      options.body = new URLSearchParams(body).toString();
    }
    return fetch(origin + path, options);
  }

  async function stored(cookie) {
    return (await request("/session", cookie)).json();
  }

  async function exists(cookie) {
    const sess = await new Promise((resolve, reject) =>
      store.get(sessionID(cookie), (err, data) =>
        err ? reject(err) : resolve(data)
      )
    );
    return !!sess;
  }

  async function plant() {
    const cookie = sessionCookie(
      await fetch(origin + "/plant", { headers: HTTPS })
    );
    expect(cookie).toBeDefined();
    return cookie;
  }

  // Logs in with a planted session and resolves with the session cookie the
  // log-in sets
  async function logInFrom(planted, user) {
    const res = await request("/sites/log-in", planted, {
      email: user.email,
      password: user.fakePassword,
    });

    expect(res.status).toBe(302);
    return { res, cookie: sessionCookie(res) };
  }

  it("signs in on a new session ID and keeps the fields still needed", async function () {
    const planted = await plant();
    const { res, cookie } = await logInFrom(planted, this.user);

    expect(res.headers.get("location")).toBe("/sites");
    expect(cookie).toBeDefined();
    expect(sessionID(cookie)).not.toBe(sessionID(planted));

    // The planted ID is gone from the store, so it is signed out
    expect(await exists(planted)).toBe(false);
    expect((await stored(planted)).uid).toBeUndefined();

    const signedIn = await stored(cookie);
    expect(signedIn.uid).toBe(this.user.uid);
    expect(signedIn.transferToken).toBe("transfer-token");
    expect(signedIn.signupTemplate).toEqual({ slug: "blog", name: "Blog" });
    expect(signedIn.planted).toBeUndefined();
  });

  it("signs in on yet another session ID after the two-factor step", async function () {
    spyOn(User.totp, "isEnabled").and.returnValue(Promise.resolve(true));
    spyOn(User.totp, "check").and.returnValue(Promise.resolve("app"));

    const planted = await plant();
    const { res, cookie: pending } = await logInFrom(planted, this.user);

    expect(res.headers.get("location")).toBe("/sites/log-in/two-factor");
    expect(sessionID(pending)).not.toBe(sessionID(planted));
    expect(await exists(planted)).toBe(false);
    expect((await stored(pending)).uid).toBeUndefined();

    const done = await request("/sites/log-in/two-factor", pending, {
      code: "123456",
    });
    const cookie = sessionCookie(done);

    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe("/sites");
    expect(sessionID(cookie)).not.toBe(sessionID(pending));
    expect(await exists(pending)).toBe(false);

    const signedIn = await stored(cookie);
    expect(signedIn.uid).toBe(this.user.uid);
    expect(signedIn.pendingTotp).toBeUndefined();
    expect(signedIn.transferToken).toBe("transfer-token");
  });

  it("carries on after a password change on a new session ID", async function () {
    spyOn(User, "endSessions").and.callThrough();

    const { cookie: before } = await logInFrom(await plant(), this.user);

    const res = await request("/sites/account/password/set", before, {
      newPasswordA: "new-password",
      newPasswordB: "new-password",
    });
    const after = sessionCookie(res);

    expect(res.status).toBe(302);
    expect(User.endSessions).toHaveBeenCalled();
    expect(sessionID(after)).not.toBe(sessionID(before));

    // A copy of the old ID, which someone else may hold, is signed out
    expect(await exists(before)).toBe(false);

    const signedIn = await stored(after);
    expect(signedIn.uid).toBe(this.user.uid);
    expect(signedIn.transferToken).toBe("transfer-token");
    expect(await User.sessionEnded(signedIn)).toBe(false);
  });
});
