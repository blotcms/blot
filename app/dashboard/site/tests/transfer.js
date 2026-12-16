// A site's owner offering it to someone else (dashboard/site/transfer.js).
// The email is a stub; the offers, the owner's password check and the
// accounts and sites are real. Nothing may move until the recipient accepts.
describe("offering a site to another account", function () {
  const express = require("express");
  const Blog = require("../../../models/blog");
  const User = require("../../../models/user");
  const client = require("../../../models/client");
  const config = require("../../../config");
  const transferInvite = require("../../../models/blog/transferInvite");
  const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");

  global.test.blog();

  let server, origin, sendOffer;

  beforeAll(function (done) {
    sendOffer = jasmine.createSpy("SITE_TRANSFER_OFFER");

    const Transfer = loadWithStubs(require.resolve("../transfer"), {
      "../../helper/email": {
        SITE_TRANSFER_OFFER: (...args) => sendOffer(...args),
      },
    });

    const app = express();

    app.use(express.urlencoded({ extended: false }));

    app.use(async function (req, res, next) {
      try {
        const blog = Blog.extend(await Blog.get({ id: req.get("x-blog") }));

        req.user = await User.getById(req.get("x-user"));
        req.blog = blog;
        res.locals.base = "/sites/" + blog.handle;
        res.locals.breadcrumbs = { add() {} };
        res.message = (url, message) =>
          res.json({
            url,
            error: message instanceof Error ? message.message : undefined,
            text: typeof message === "string" ? message : undefined,
          });
        next();
      } catch (err) {
        next(err);
      }
    });

    app.use("/transfer", Transfer);

    app.use(function (err, req, res, next) {
      res.status(400).json({ error: err.message });
    });

    server = app.listen(0, function () {
      origin = "http://localhost:" + server.address().port;
      done();
    });
  });

  afterAll(function (done) {
    server.close(done);
  });

  beforeEach(function () {
    sendOffer.calls.reset();
    sendOffer.and.callFake(async () => {});
  });

  afterEach(async function () {
    await transferInvite.cancel(this.blog.id);
    await client.del("transfer:sent:" + this.user.uid);
  });

  async function post(spec, path, fields) {
    const res = await fetch(origin + "/transfer" + path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-blog": spec.blog.id,
        "x-user": spec.user.uid,
      },
      body: new URLSearchParams(fields).toString(),
    });

    return res.json();
  }

  function offer(spec, email, password) {
    return post(spec, "/", {
      email,
      password: password === undefined ? spec.user.fakePassword : password,
    });
  }

  // Everything an accepted transfer would change
  async function snapshot(spec) {
    const blog = await Blog.get({ id: spec.blog.id });
    const owner = await User.getById(spec.user.uid);

    return { owner: blog.owner, blogs: owner.blogs.slice() };
  }

  it("emails a link to the address and changes nothing else", async function () {
    const before = await snapshot(this);
    const result = await offer(this, "  New.Owner@Example.com ");

    expect(result.text).toBe("Sent a link to new.owner@example.com");

    const pending = await transferInvite.pending(this.blog.id);

    expect(pending).toEqual(
      jasmine.objectContaining({
        blogID: this.blog.id,
        from: this.user.uid,
        email: "new.owner@example.com",
      })
    );

    expect(sendOffer).toHaveBeenCalledTimes(1);

    const [account, locals] = sendOffer.calls.argsFor(0);

    expect(account).toBeNull();
    expect(locals.email).toBe("new.owner@example.com");
    expect(locals.url).toBe(
      config.protocol + config.host + "/sites/transfer/" + pending.token
    );
    expect(locals.ownerEmail).toBe(this.user.email);
    expect(await snapshot(this)).toEqual(before);
  });

  it("needs the owner's password", async function () {
    for (const password of ["wrong password", ""]) {
      const result = await offer(this, "new@example.com", password);

      expect(result.error).toMatch(/password/i);
    }

    expect(await transferInvite.pending(this.blog.id)).toBeNull();
    expect(sendOffer).not.toHaveBeenCalled();
  });

  it("refuses an address that isn't one", async function () {
    for (const email of [
      "",
      "no-at-sign.example.com",
      "two@@example.com",
      "a@b",
      "a@b.",
      "a b@example.com",
      "@example.com",
    ]) {
      const result = await offer(this, email);

      expect(result.error).toBe("Please enter the email address to send it to");
    }

    expect(await transferInvite.pending(this.blog.id)).toBeNull();
    expect(sendOffer).not.toHaveBeenCalled();
  });

  it("refuses the owner's own address, in any case", async function () {
    const result = await offer(this, this.user.email.toUpperCase());

    expect(result.error).toBe("That is your own email address");
    expect(await transferInvite.pending(this.blog.id)).toBeNull();
    expect(sendOffer).not.toHaveBeenCalled();
  });

  it("replaces an earlier offer, which then no longer works", async function () {
    await offer(this, "first@example.com");
    const first = await transferInvite.pending(this.blog.id);

    await offer(this, "second@example.com");
    const second = await transferInvite.pending(this.blog.id);

    expect(second.token).not.toBe(first.token);
    expect(second.email).toBe("second@example.com");
    expect(await transferInvite.get(first.token)).toBeNull();
    expect(await transferInvite.get(second.token)).not.toBeNull();
  });

  it("can be cancelled, leaving the site where it was", async function () {
    const before = await snapshot(this);

    await offer(this, "new@example.com");
    const { token } = await transferInvite.pending(this.blog.id);

    const result = await post(this, "/cancel", {});

    expect(result.text).toBe("Cancelled the transfer");
    expect(await transferInvite.pending(this.blog.id)).toBeNull();
    expect(await transferInvite.get(token)).toBeNull();
    expect(await snapshot(this)).toEqual(before);
  });

  it("can't be cancelled or replaced while the recipient is paying", async function () {
    await offer(this, "new@example.com");
    const pending = await transferInvite.pending(this.blog.id);

    await transferInvite.reserve(pending, "some-other-account");

    const replaced = await offer(this, "someone-else@example.com");
    const cancelled = await post(this, "/cancel", {});

    expect(replaced.error).toMatch(/accepting it right now/);
    expect(cancelled.error).toMatch(/accepting it right now/);
    expect((await transferInvite.pending(this.blog.id)).token).toBe(
      pending.token
    );
  });

  it("stops after a day's limit of emails", async function () {
    await client.set("transfer:sent:" + this.user.uid, "10", { EX: 60 });

    const result = await offer(this, "new@example.com");

    expect(result.error).toMatch(/too many transfers today/);
    expect(await transferInvite.pending(this.blog.id)).toBeNull();
    expect(sendOffer).not.toHaveBeenCalled();
  });

  it("moves nothing if the email can't be sent", async function () {
    sendOffer.and.callFake(async () => {
      throw new Error("mail is down");
    });

    const result = await offer(this, "new@example.com");

    expect(result.error).toBe("mail is down");
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
  });
});
