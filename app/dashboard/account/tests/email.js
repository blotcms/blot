// Changing the account's email (dashboard/account/email.js). The account, the
// pending change and the sessions are real; the emails are stubs.
describe("account email change", function () {
  const express = require("express");
  const Email = require("../email");
  const User = require("../../../models/user");
  const Mail = require("../../../helper/email");
  const client = require("../../../models/client");
  const { MAX_EMAIL_LENGTH } = require("../../../models/user/auth-limits");

  let user, other, session, listener, origin;

  // A session as express-session gives one: regenerate swaps in a new
  // session with the same fields, as a new session ID would
  function fakeSession(fields) {
    const value = Object.assign({}, fields);
    Object.defineProperty(value, "regenerate", {
      value: function (callback) {
        session = fakeSession({});
        callback();
      },
    });
    return value;
  }

  // The router in an app of its own, with what the dashboard puts in front
  // of it: the session and the signed-in account, loaded on each request
  beforeAll(function (done) {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(async function (req, res, next) {
      try {
        Object.defineProperty(req, "session", {
          get: () => session,
          set: (value) => {
            session = value;
          },
        });
        req.user = User.extend(await User.getById(session.uid));
        res.render = function (view, locals) {
          res.json({ view: view, locals: locals });
        };
        res.message = function (location, text) {
          res.json({
            message: location,
            text: text instanceof Error ? text.message : text,
            error: text instanceof Error,
          });
        };
        next();
      } catch (err) {
        next(err);
      }
    });
    app.use("/sites/account/email", Email);
    app.use(function (err, req, res, next) {
      res.status(400).json({ error: err.message });
    });
    listener = app.listen(0, function () {
      origin = "http://localhost:" + listener.address().port;
      done();
    });
  });

  afterAll(function (done) {
    listener.close(done);
  });

  beforeEach(async function () {
    const stamp = Date.now() + "-" + Math.random().toString(36).slice(2);
    user = await User.create(
      "old-" + stamp + "@example.com",
      await User.hashPassword("right"),
      {},
      {}
    );
    other = null;
    session = fakeSession({ uid: user.uid, authenticatedAt: Date.now() });
    spyOn(Mail, "EMAIL_CHANGE_CONFIRM").and.callFake(async () => {});
    spyOn(Mail, "EMAIL_CHANGED").and.callFake(async () => {});
  });

  afterEach(async function () {
    if (user) await User.remove(user.uid);
    if (other) await User.remove(other.uid);
  });

  async function request(method, path, body) {
    const res = await fetch(origin + "/sites/account/email" + path, {
      method: method,
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: method === "GET" ? undefined : new URLSearchParams(body || {}),
    });
    if (res.status === 302) return { redirect: res.headers.get("location") };
    const json = await res.json();
    json.status = res.status;
    return json;
  }

  async function stored() {
    return (await User.getById(user.uid)).email;
  }

  // Asks for the change and resolves with the token from the emailed link
  async function ask(email) {
    const result = await request("POST", "/", {
      email: email,
      password: "right",
    });
    expect(result.text).toContain("We sent a confirmation link to " + email);
    const locals = Mail.EMAIL_CHANGE_CONFIRM.calls.mostRecent().args[1];
    expect(locals.email).toEqual(email);
    return locals.url.split("/confirm/")[1];
  }

  it("refuses a wrong password and stores nothing", async function () {
    const result = await request("POST", "/", {
      email: "new@example.com",
      password: "wrong",
    });

    expect(result.status).toEqual(400);
    expect(result.error).toMatch(/incorrect/);
    expect(await stored()).toEqual(user.email);
    expect(Mail.EMAIL_CHANGE_CONFIRM).not.toHaveBeenCalled();
    for (const found of await client.keys(User.key.emailChange("*"))) {
      expect(await client.get(found)).not.toContain(user.uid);
    }
  });

  it("refuses a missing password", async function () {
    const result = await request("POST", "/", { email: "new@example.com" });
    expect(result.error).toMatch(/password/);
    expect(Mail.EMAIL_CHANGE_CONFIRM).not.toHaveBeenCalled();
  });

  it("rejects an email that exceeds the length limit", async function () {
    const tooLong =
      "a".repeat(MAX_EMAIL_LENGTH - "@example.com".length + 1) + "@example.com";
    const result = await request("POST", "/", {
      email: tooLong,
      password: "right",
    });
    expect(result.error).toEqual("Email address is too long");
    expect(Mail.EMAIL_CHANGE_CONFIRM).not.toHaveBeenCalled();
  });

  it("sends an account without a password to set one first", async function () {
    await User.set(user.uid, { passwordHash: "" });
    const result = await request("POST", "/", {
      email: "new@example.com",
      password: "",
    });
    expect(result.redirect).toEqual("/sites/account/password/set");
    expect(Mail.EMAIL_CHANGE_CONFIRM).not.toHaveBeenCalled();
  });

  it("emails a link to the new address without changing the email", async function () {
    const email = "new-" + user.uid.toLowerCase() + "@example.com";
    const token = await ask(email);

    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(await stored()).toEqual(user.email);
    expect(Mail.EMAIL_CHANGED).not.toHaveBeenCalled();

    // Only the hash of the token is stored
    expect(await client.exists("email_change:" + token)).toBe(0);
    expect(await User.emailChange.get(token)).toEqual({
      uid: user.uid,
      email: email,
    });
    const ttl = await client.ttl(
      User.key.emailChange(
        require("crypto").createHash("sha256").update(token).digest("hex")
      )
    );
    expect(ttl).toBeGreaterThan(3500);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it("only shows a button when the link is opened", async function () {
    const email = "new-" + user.uid.toLowerCase() + "@example.com";
    const token = await ask(email);

    const page = await request("GET", "/confirm/" + token);
    expect(page.view).toEqual("dashboard/account/email-confirm");
    expect(page.locals.newEmail).toEqual(email);
    expect(await stored()).toEqual(user.email);
  });

  it("changes the email once with a valid link, and tells the old address", async function () {
    const former = user.email;
    const email = "new-" + user.uid.toLowerCase() + "@example.com";
    const token = await ask(email);

    const result = await request("POST", "/confirm/" + token);
    expect(result.message).toEqual("/sites/account");
    expect(result.error).toBe(false);
    expect(await stored()).toEqual(email);
    expect((await User.getByEmail(email)).uid).toEqual(user.uid);
    expect(await User.getByEmail(former)).toBeNull();

    expect(Mail.EMAIL_CHANGED).toHaveBeenCalledTimes(1);
    const locals = Mail.EMAIL_CHANGED.calls.mostRecent().args[1];
    expect(locals.email).toEqual(former);
    expect(locals.newEmail).toContain("example\\.com");

    // Single use
    const again = await request("POST", "/confirm/" + token);
    expect(again.error).toBe(true);
    expect(again.text).toMatch(/expired or was already used/);
    expect(Mail.EMAIL_CHANGED).toHaveBeenCalledTimes(1);
  });

  it("refuses an unknown or expired link", async function () {
    const unknown = "a".repeat(64);
    for (const token of [unknown, "not-a-token"]) {
      const page = await request("GET", "/confirm/" + token);
      expect(page.error).toBe(true);
      const post = await request("POST", "/confirm/" + token);
      expect(post.error).toBe(true);
    }

    const email = "new-" + user.uid.toLowerCase() + "@example.com";
    const token = await ask(email);
    // Lapsed: Redis has dropped the key
    await client.del(
      User.key.emailChange(
        require("crypto").createHash("sha256").update(token).digest("hex")
      )
    );
    const expired = await request("POST", "/confirm/" + token);
    expect(expired.error).toBe(true);
    expect(await stored()).toEqual(user.email);
    expect(Mail.EMAIL_CHANGED).not.toHaveBeenCalled();
  });

  it("refuses a link opened by another account and leaves it usable", async function () {
    const email = "new-" + user.uid.toLowerCase() + "@example.com";
    const token = await ask(email);

    other = await User.create(
      "other-" + user.uid.toLowerCase() + "@example.com",
      await User.hashPassword("right"),
      {},
      {}
    );
    const own = session;
    session = fakeSession({ uid: other.uid, authenticatedAt: Date.now() });

    const result = await request("POST", "/confirm/" + token);
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/another account/);
    expect((await User.getById(other.uid)).email).toEqual(other.email);

    session = own;
    expect((await request("POST", "/confirm/" + token)).error).toBe(false);
    expect(await stored()).toEqual(email);
  });

  it("refuses the change if another account took the address meanwhile", async function () {
    const email = "taken-" + user.uid.toLowerCase() + "@example.com";
    const token = await ask(email);

    other = await User.create(email, await User.hashPassword("x"), {}, {});

    const result = await request("POST", "/confirm/" + token);
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/in use/);
    expect(await stored()).toEqual(user.email);
    expect(Mail.EMAIL_CHANGED).not.toHaveBeenCalled();
  });

  it("signs out every other session and keeps this one", async function () {
    const elsewhere = { uid: user.uid, authenticatedAt: Date.now() - 1000 };
    const token = await ask("new-" + user.uid.toLowerCase() + "@example.com");

    await request("POST", "/confirm/" + token);

    expect(await User.sessionEnded(elsewhere)).toBe(true);
    expect(session.uid).toEqual(user.uid);
    expect(await User.sessionEnded(session)).toBe(false);
  });

  it("limits how many links an account can send in a day", async function () {
    for (let i = 0; i < 5; i++)
      await ask("new-" + i + "-" + user.uid.toLowerCase() + "@example.com");

    const result = await request("POST", "/", {
      email: "new-6-" + user.uid.toLowerCase() + "@example.com",
      password: "right",
    });
    expect(result.error).toMatch(/too many/);
    expect(Mail.EMAIL_CHANGE_CONFIRM).toHaveBeenCalledTimes(5);
  });
});
