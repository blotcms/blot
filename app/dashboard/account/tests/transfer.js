// Accepting a site that its owner offered (dashboard/account/transfer.js).
// The billing steps it shares with creating a site, the PayPal return and
// the emails are stubs; the offers, accounts and sites are real, so what the
// recipient's POST moves, and what it leaves alone, is the real thing.
describe("accepting a site from another account", function () {
  const express = require("express");
  const Blog = require("../../../models/blog");
  const User = require("../../../models/user");
  const client = require("../../../models/client");
  const config = require("../../../config");
  const transferInvite = require("../../../models/blog/transferInvite");
  const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");

  const NOT_FOUND = /expired or was cancelled/;

  global.test.blog();

  let server, origin, session, steps, sent, Transfer;

  beforeAll(function (done) {
    steps = {
      restoreForm: (req, res, next) => next(),
      validateSubscription: (req, res, next) => next(),
      confirmSubscription: (req, res, next) => next(),
      updateSubscription: (req, res, next) => next(),
    };
    sent = {
      SITE_TRANSFERRED: jasmine.createSpy("SITE_TRANSFERRED"),
      SITE_RECEIVED: jasmine.createSpy("SITE_RECEIVED"),
    };

    Transfer = loadWithStubs(require.resolve("../transfer"), {
      "./create-site": {
        billing: {
          costOf: () => ({ quote: "quote-1" }),
          paypalSeatNeeded: () => false,
          restoreForm: (...args) => steps.restoreForm(...args),
          validateSubscription: (...args) =>
            steps.validateSubscription(...args),
          confirmSubscription: (...args) => steps.confirmSubscription(...args),
          updateSubscription: (...args) => steps.updateSubscription(...args),
        },
      },
      "../webhooks/paypal_webhook": { updateSubscription: async () => {} },
      "../../helper/email": {
        SITE_TRANSFERRED: (...args) => sent.SITE_TRANSFERRED(...args),
        SITE_RECEIVED: (...args) => sent.SITE_RECEIVED(...args),
      },
    });

    const app = express();

    app.use(express.urlencoded({ extended: false }));

    app.use(async function (req, res, next) {
      try {
        const uid = req.get("x-user");

        req.session = session;
        if (uid) {
          session.uid = uid;
          req.user = await User.getById(uid);
        } else {
          delete session.uid;
        }
        res.locals.breadcrumbs = [{}, {}, {}];
        res.render = (view, locals) => res.json({ view, locals });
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

    app.use("/sites/transfer", Transfer.offer);
    app.use("/sites/account/transfer", Transfer);

    app.use(function (err, req, res, next) {
      res.status(500).json({ failed: err.message });
    });

    server = app.listen(0, function () {
      origin = "http://localhost:" + server.address().port;
      done();
    });
  });

  afterAll(function (done) {
    server.close(done);
  });

  beforeEach(async function () {
    session = {};
    sent.SITE_TRANSFERRED.calls.reset();
    sent.SITE_RECEIVED.calls.reset();
    steps.updateSubscription = (req, res, next) => next();

    const stamp = Date.now() + Math.floor(Math.random() * 1000);
    const hash = await User.hashPassword("recipient-password");

    this.recipient = await User.create(
      "accept-recipient-" + stamp + "@example.com",
      hash,
      {},
      {}
    );
    this.stranger = await User.create(
      "accept-stranger-" + stamp + "@example.com",
      hash,
      {},
      {}
    );
    this.extraBlogs = [];

    this.token = await transferInvite.create(
      this.blog.id,
      this.user.uid,
      this.recipient.email
    );
  });

  afterEach(async function () {
    await transferInvite.cancel(this.blog.id);
    for (const id of this.extraBlogs.concat(this.blog.id))
      await Blog.remove(id).catch(() => {});
    await User.remove(this.recipient.uid).catch(() => {});
    await User.remove(this.stranger.uid).catch(() => {});
  });

  async function request(method, path, { uid, fields } = {}) {
    const options = {
      method,
      redirect: "manual",
      headers: { "x-user": uid || "" },
    };

    if (fields) {
      options.headers["content-type"] = "application/x-www-form-urlencoded";
      options.body = new URLSearchParams(fields).toString();
    }

    const res = await fetch(origin + path, options);
    const type = res.headers.get("content-type") || "";

    return {
      status: res.status,
      location: res.headers.get("location"),
      body: type.includes("json") ? await res.json() : null,
    };
  }

  function acceptPath(spec, token) {
    return "/sites/account/transfer/" + (token || spec.token);
  }

  function accept(spec, uid, fields) {
    return request("POST", acceptPath(spec), {
      uid: uid || spec.recipient.uid,
      fields: Object.assign({ quote: "quote-1" }, fields),
    });
  }

  // Where the site, and each account's list of sites, stand
  async function standing(spec, blogID) {
    const blog = await Blog.get({ id: blogID || spec.blog.id });
    const accounts = {};

    for (const name of ["user", "recipient", "stranger"])
      accounts[name] = (await User.getById(spec[name].uid)).blogs.slice();

    return { owner: blog && blog.owner, accounts };
  }

  describe("the link in the email", function () {
    it("says nothing is there for a token that isn't an offer", async function () {
      for (const token of ["nonsense", "0".repeat(48)]) {
        const res = await request("GET", "/sites/transfer/" + encodeURI(token));

        expect(res.status).toBe(404);
        expect(res.body.view).toBe("dashboard/transfer-offer");
        expect(res.body.locals.offer).toBeUndefined();
      }

      expect(session.transferToken).toBeUndefined();
    });

    it("says nothing is there once the offer has expired or been cancelled", async function () {
      await client.pExpire("transfer:" + this.token, 1);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(
        (await request("GET", "/sites/transfer/" + this.token)).status
      ).toBe(404);

      this.token = await transferInvite.create(
        this.blog.id,
        this.user.uid,
        this.recipient.email
      );
      await transferInvite.cancel(this.blog.id);

      expect(
        (await request("GET", "/sites/transfer/" + this.token)).status
      ).toBe(404);
    });

    it("says nothing is there for a site that has been deleted", async function () {
      const doomed = await Blog.create(this.user.uid, {
        handle: "doomed" + Date.now(),
      });
      const token = await transferInvite.create(
        doomed.id,
        this.user.uid,
        this.recipient.email
      );

      await Blog.remove(doomed.id);

      expect((await request("GET", "/sites/transfer/" + token)).status).toBe(
        404
      );
    });

    it("keeps the token for log-in when signed out, and moves nothing", async function () {
      const before = await standing(this);
      const res = await request("GET", "/sites/transfer/" + this.token);

      expect(res.status).toBe(200);
      expect(res.body.locals.offer.logIn).toBe(
        "/sites/log-in?then=" +
          encodeURIComponent("/sites/account/transfer/" + this.token)
      );
      expect(session.transferToken).toBe(this.token);
      expect(await standing(this)).toEqual(before);
    });

    it("sends someone signed in to the page to accept", async function () {
      const res = await request("GET", "/sites/transfer/" + this.token, {
        uid: this.recipient.uid,
      });

      expect(res.status).toBe(302);
      expect(res.location).toBe("/sites/account/transfer/" + this.token);
    });
  });

  describe("the page to accept", function () {
    it("shows the site and its cost to another account, and moves nothing", async function () {
      const before = await standing(this);
      const res = await request("GET", acceptPath(this), {
        uid: this.recipient.uid,
      });

      expect(res.status).toBe(200);
      expect(res.body.view).toBe("dashboard/account/transfer");
      expect(res.body.locals).toEqual(
        jasmine.objectContaining({
          token: this.token,
          owner: this.user.email,
          cost: { quote: "quote-1" },
        })
      );
      expect(await standing(this)).toEqual(before);
    });

    it("turns away a token that isn't a live offer", async function () {
      session.transferToken = "0".repeat(48);

      for (const token of ["0".repeat(48), "nonsense"]) {
        const res = await request("GET", acceptPath(this, token), {
          uid: this.recipient.uid,
        });

        expect(res.body.url).toBe("/sites");
        expect(res.body.error).toMatch(NOT_FOUND);
      }

      expect(session.transferToken).toBeUndefined();
    });

    it("turns away the offer's own sender", async function () {
      session.transferToken = this.token;

      const res = await request("GET", acceptPath(this), {
        uid: this.user.uid,
      });

      expect(res.body.error).toMatch(/You sent this transfer/);
      expect(session.transferToken).toBeUndefined();
      expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
    });

    it("turns away an offer once the site has changed hands", async function () {
      await client.hSet(
        Blog.key.info(this.blog.id),
        "owner",
        this.stranger.uid
      );

      const res = await request("GET", acceptPath(this), {
        uid: this.recipient.uid,
      });

      expect(res.body.error).toMatch(NOT_FOUND);
    });

    it("turns away an offer for a site that is being deleted", async function () {
      await client.zAdd(Blog.key.removing, {
        score: Date.now() + 60 * 60 * 1000,
        value: this.blog.id,
      });

      try {
        const res = await request("GET", acceptPath(this), {
          uid: this.recipient.uid,
        });

        expect(res.body.error).toMatch(NOT_FOUND);
      } finally {
        await client.zRem(Blog.key.removing, this.blog.id);
      }
    });

    it("turns away an offer that a newer one replaced", async function () {
      const first = this.token;

      await transferInvite.create(
        this.blog.id,
        this.user.uid,
        "new@example.com"
      );

      const res = await request("GET", acceptPath(this, first), {
        uid: this.recipient.uid,
      });

      expect(res.body.error).toMatch(NOT_FOUND);
    });
  });

  describe("accepting", function () {
    it("gives the site to the accepting account and leaves its addresses alone", async function () {
      await Blog.set(this.blog.id, {
        domain: "accepted-" + Date.now() + ".test",
      });

      const blog = await Blog.get({ id: this.blog.id });
      const hosts = [
        "handle:" + blog.handle,
        "domain:" + blog.domain,
        "domain:www." + blog.domain,
        "domain:" + blog.handle + "." + config.host,
      ];

      session.transferToken = this.token;

      const res = await accept(this);

      expect(res.body.text).toBe("This site is yours");
      expect(res.body.url).toBe("/sites/" + blog.handle);

      const after = await standing(this);

      expect(after.owner).toBe(this.recipient.uid);
      expect(after.accounts.recipient).toEqual([this.blog.id]);
      expect(after.accounts.user).not.toContain(this.blog.id);
      expect(after.accounts.stranger).toEqual([]);

      for (const host of hosts) expect(await client.get(host)).toBe(blog.id);

      expect(session.transferToken).toBeUndefined();
      expect(await transferInvite.get(this.token)).toBeNull();
      expect(await transferInvite.pending(this.blog.id)).toBeNull();
    });

    it("emails both accounts, each once", async function () {
      await accept(this);

      expect(sent.SITE_TRANSFERRED).toHaveBeenCalledTimes(1);
      expect(sent.SITE_TRANSFERRED.calls.argsFor(0)[0]).toBe(this.user.uid);
      expect(sent.SITE_RECEIVED).toHaveBeenCalledTimes(1);
      expect(sent.SITE_RECEIVED.calls.argsFor(0)[0]).toBe(this.recipient.uid);
    });

    it("can't be accepted a second time", async function () {
      await accept(this);

      const again = await accept(this, this.stranger.uid);

      expect(again.body.error).toMatch(NOT_FOUND);
      expect((await Blog.get({ id: this.blog.id })).owner).toBe(
        this.recipient.uid
      );
      expect(sent.SITE_RECEIVED).toHaveBeenCalledTimes(1);
    });

    it("only gives the site once when the button is pressed twice at once", async function () {
      const [first, second] = await Promise.all([accept(this), accept(this)]);
      const messages = [first, second].map((res) => res.body);

      expect(
        messages.filter((m) => m.text === "This site is yours").length
      ).toBe(1);
      expect(
        messages.filter((m) =>
          /accepted meanwhile|expired or was cancelled/.test(m.error)
        ).length
      ).toBe(1);
      expect((await User.getById(this.recipient.uid)).blogs).toEqual([
        this.blog.id,
      ]);
      expect(sent.SITE_RECEIVED).toHaveBeenCalledTimes(1);
    });

    it("moves nothing when the cost on the form isn't the cost now", async function () {
      const before = await standing(this);
      const updateSubscription = jasmine.createSpy("updateSubscription");

      steps.updateSubscription = updateSubscription;

      const res = await accept(this, null, { quote: "an-older-quote" });

      expect(res.body.error).toMatch(/has changed/);
      expect(updateSubscription).not.toHaveBeenCalled();
      expect(await standing(this)).toEqual(before);
      expect(await transferInvite.get(this.token)).not.toBeNull();
    });

    it("moves nothing, and keeps the offer, when the payment fails", async function () {
      const before = await standing(this);

      steps.updateSubscription = (req, res, next) =>
        next(new Error("Your card was declined"));

      const res = await accept(this);

      expect(res.status).toBe(500);
      expect(res.body.failed).toBe("Your card was declined");
      expect(await standing(this)).toEqual(before);
      expect(await transferInvite.get(this.token)).not.toBeNull();
      expect(sent.SITE_RECEIVED).not.toHaveBeenCalled();
    });

    it("moves nothing while another account is paying for the same offer", async function () {
      const before = await standing(this);
      const updateSubscription = jasmine.createSpy("updateSubscription");

      await transferInvite.reserve(
        await transferInvite.get(this.token),
        this.stranger.uid
      );
      steps.updateSubscription = updateSubscription;

      const res = await accept(this);

      expect(res.body.error).toMatch(/Someone else is accepting/);
      expect(updateSubscription).not.toHaveBeenCalled();
      expect(await standing(this)).toEqual(before);
    });

    it("moves nothing when the owner cancels while the payment is made", async function () {
      const before = await standing(this);

      steps.updateSubscription = async (req, res, next) => {
        await transferInvite.cancel(this.blog.id);
        next();
      };

      const res = await accept(this);

      expect(res.body.error).toMatch(/cancelled or accepted meanwhile/);
      expect(await standing(this)).toEqual(before);
      expect(sent.SITE_RECEIVED).not.toHaveBeenCalled();
    });

    it("moves nothing when the offer lapses while the payment is made", async function () {
      const before = await standing(this);

      steps.updateSubscription = async (req, res, next) => {
        await client.del("transfer:" + this.token);
        next();
      };

      const res = await accept(this);

      expect(res.body.error).toMatch(/cancelled or accepted meanwhile/);
      expect(await standing(this)).toEqual(before);
    });

    it("doesn't resurrect a site deleted while the payment is made", async function () {
      const doomed = await Blog.create(this.user.uid, {
        handle: "doomed" + Date.now(),
      });

      this.extraBlogs.push(doomed.id);
      this.token = await transferInvite.create(
        doomed.id,
        this.user.uid,
        this.recipient.email
      );
      steps.updateSubscription = async (req, res, next) => {
        await Blog.remove(doomed.id);
        next();
      };

      const res = await accept(this);

      expect(res.body.error).toMatch(/cancelled or accepted meanwhile/);
      expect(await Blog.get({ id: doomed.id })).toBeUndefined();
      expect((await User.getById(this.recipient.uid)).blogs).toEqual([]);
      expect(sent.SITE_RECEIVED).not.toHaveBeenCalled();
    });

    it("doesn't list a site deleted just before it moves", async function () {
      const doomed = await Blog.create(this.user.uid, {
        handle: "doomed" + Date.now(),
      });
      const transfer = Blog.transfer;

      this.extraBlogs.push(doomed.id);
      this.token = await transferInvite.create(
        doomed.id,
        this.user.uid,
        this.recipient.email
      );
      spyOn(Blog, "transfer").and.callFake(async (...args) => {
        await Blog.remove(doomed.id);
        return transfer(...args);
      });

      const res = await accept(this);

      expect(res.status).toBe(500);
      expect(await Blog.get({ id: doomed.id })).toBeUndefined();
      expect((await User.getById(this.recipient.uid)).blogs).toEqual([]);
      expect((await User.getById(this.user.uid)).blogs).not.toContain(
        doomed.id
      );
      expect(sent.SITE_RECEIVED).not.toHaveBeenCalled();
    });

    it("can't be done by signing in as the sender", async function () {
      const before = await standing(this);
      const res = await accept(this, this.user.uid);

      expect(res.body.error).toMatch(/You sent this transfer/);
      expect(await standing(this)).toEqual(before);
    });
  });
});
