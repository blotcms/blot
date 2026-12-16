// The Domain page's form (dashboard/site/domain/index.js): what is saved,
// what is looked up in DNS and what the host lookup holds afterwards. DNS and
// the fetch of the new domain are stubs; the blogs and their lookup keys are
// real.
describe("saving a site's domain", function () {
  const express = require("express");
  const Blog = require("../../../../models/blog");
  const client = require("../../../../models/client");
  const config = require("../../../../config");
  const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");

  const IN_USE = "That domain was already in use.";

  global.test.blog();

  let server, origin, verify, autoSSL, session, limiterKey;

  beforeAll(function (done) {
    verify = jasmine.createSpy("verify");
    autoSSL = jasmine.createSpy("autoSSL");

    const Domain = loadWithStubs(require.resolve(".."), {
      "./verify": (...args) => verify(...args),
      "../../../sandbox/fetch": { one: (...args) => autoSSL(...args) },
      "../../../helper/cdnSpike/site": { stored: async () => null },
    });

    const app = express();

    app.use(express.urlencoded({ extended: false }));

    app.use(async function (req, res, next) {
      try {
        const blog = Blog.extend(await Blog.get({ id: req.get("x-blog") }));

        // req.user.uid only keys the save rate limit (20 a minute), which
        // every spec here would share: one key per spec keeps them apart
        req.user = { uid: limiterKey };
        req.blog = blog;
        req.session = session;
        res.locals.base = "/sites/" + blog.handle;
        res.locals.dashboardBase = res.locals.base;
        res.locals.breadcrumbs = { add() {} };
        // As util/message.js reads it: only an Error or a string gives text,
        // so the errors object Blog.set rejects with gives none. `raw` is
        // what the route passed.
        res.message = (url, message) =>
          res.json({
            url,
            error: message instanceof Error ? message.message : undefined,
            text: typeof message === "string" ? message : undefined,
            raw: message instanceof Error ? undefined : message,
          });
        next();
      } catch (err) {
        next(err);
      }
    });

    app.use("/domain", Domain);

    app.use(function (err, req, res, next) {
      res.status(500).json({ failed: String(err && err.message) });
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
    const stamp = Date.now() + Math.floor(Math.random() * 1000);

    limiterKey = "save-domain-spec-" + stamp;
    session = {
      save() {},
    };
    verify.calls.reset();
    verify.and.callFake(async () => true);
    autoSSL.calls.reset();
    autoSSL.and.callFake(async () => ({}));

    this.other = await Blog.create(this.user.uid, {
      handle: "savedomain" + stamp,
    });
    this.domain = "save-domain-" + stamp + ".test";
    this.www = "www." + this.domain;
    this.extra = [];
  });

  afterEach(async function () {
    await Blog.remove(this.other.id).catch(() => {});
    await client.del(
      [this.domain, this.www].concat(this.extra).map((host) => "domain:" + host)
    );
  });

  async function post(blogID, fields) {
    const res = await fetch(origin + "/domain", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-blog": blogID,
      },
      body: new URLSearchParams(fields).toString(),
    });

    return res.json();
  }

  // Why a refusal was refused, as the route handed it over: an Error's
  // message, or the field of the errors object Blog.set rejects with
  function reason(result) {
    if (result.error) return result.error;
    const raw = result.raw || {};
    const found = raw.domain || raw.handle;
    return found && found.message ? found.message : found;
  }

  async function lookup(host) {
    return client.get("domain:" + host);
  }

  describe("a domain whose DNS points at Blot", function () {
    it("is attached, checked against Blot's own address and host, and warmed up", async function () {
      const result = await post(this.blog.id, { domain: this.domain });

      expect(result.text).toBe("Domain added");
      expect(await lookup(this.domain)).toBe(this.blog.id);
      expect(await lookup(this.www)).toBe(this.blog.id);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify.calls.argsFor(0)[0]).toEqual({
        hostname: this.domain,
        handle: this.blog.handle,
        ourIP: config.ip,
        ourIPv6: config.ipv6,
        ourHost: config.host,
      });
      expect(autoSSL.calls.argsFor(0)[0].url).toBe("https://" + this.domain);
    });

    it("clears an earlier warning", async function () {
      // as verify.js stores one: a refused domain always carries the
      // nameservers it found, which the page reads
      session[this.blog.id + ":domainWarning"] = {
        hostname: this.domain,
        nameservers: [],
      };
      session[this.blog.id + ":domainError"] = { hostname: this.domain };

      await post(this.blog.id, { domain: this.domain });

      expect(session[this.blog.id + ":domainWarning"]).toBeUndefined();
      expect(session[this.blog.id + ":domainError"]).toBeUndefined();
    });

    it("replaces the site's earlier domain and frees its hosts", async function () {
      const first = "first-" + this.domain;
      this.extra.push(first, "www." + first);

      await post(this.blog.id, { domain: first });
      await post(this.blog.id, { domain: this.domain });

      expect(await lookup(first)).toBeNull();
      expect(await lookup("www." + first)).toBeNull();
      expect(await lookup(this.domain)).toBe(this.blog.id);
      expect((await Blog.get({ id: this.blog.id })).domain).toBe(this.domain);
    });
  });

  describe("a domain whose DNS isn't ready", function () {
    beforeEach(function () {
      verify.and.callFake(async () => {
        throw Object.assign(new Error("NO_A_RECORD"), {
          nameservers: ["ns1.dns-provider.example"],
        });
      });
      spyOn(console, "log");
    });

    it("is saved with its problem kept for the page, and still warmed up", async function () {
      const result = await post(this.blog.id, { domain: this.domain });

      expect(result.text).toBe("Domain saved. Verification is still pending.");
      expect(result.url).toMatch(/\/domain\/custom$/);
      expect(session[this.blog.id + ":domainWarning"]).toEqual(
        jasmine.objectContaining({
          hostname: this.domain,
          code: "NO_A_RECORD",
          nameservers: ["ns1.dns-provider.example"],
        })
      );
      expect(autoSSL).toHaveBeenCalled();
    });

    it("is marked as checked again the second time", async function () {
      await post(this.blog.id, { domain: this.domain });
      await post(this.blog.id, { domain: this.domain });

      expect(session[this.blog.id + ":domainWarning"].revalidation).toBe(true);
    });
  });

  describe("a domain another site has", function () {
    beforeEach(async function () {
      await Blog.set(this.other.id, { domain: this.domain });
    });

    it("is refused without being looked up in DNS", async function () {
      for (const entry of [this.domain, this.www, this.domain.toUpperCase()]) {
        const result = await post(this.blog.id, { domain: entry });

        expect(reason(result)).toBe(IN_USE);
        expect(result.url).toMatch(/\/domain\/custom$/);
      }

      expect(verify).not.toHaveBeenCalled();
      expect(autoSSL).not.toHaveBeenCalled();
      expect(await lookup(this.domain)).toBe(this.other.id);
      expect(await lookup(this.www)).toBe(this.other.id);
      expect((await Blog.get({ id: this.blog.id })).domain).toBe("");
    });

    // Pending: the site's current domain is removed before the new one is
    // checked, so a refused change also loses the domain it had
    xit("leaves the site's own domain in place when the change is refused", async function () {
      const own = "own-" + this.domain;
      this.extra.push(own, "www." + own);

      await post(this.blog.id, { domain: own });
      await post(this.blog.id, { domain: this.domain });

      expect((await Blog.get({ id: this.blog.id })).domain).toBe(own);
      expect(await lookup(own)).toBe(this.blog.id);
    });
  });

  describe("what is typed", function () {
    // Pending: Blog.set rejects with an errors object, which res.message
    // turns into no text, so a refused domain redirects without a reason
    xit("shows the person why a domain was refused", async function () {
      await Blog.set(this.other.id, { domain: this.domain });

      const result = await post(this.blog.id, { domain: this.domain });

      expect(result.error || result.text).toBe(IN_USE);
    });

    it("is reduced to a lower-case host before it is saved and checked", async function () {
      const result = await post(this.blog.id, {
        domain: " HTTPS://" + this.www.toUpperCase() + "./about",
      });

      expect(result.text).toBe("Domain added");
      expect((await Blog.get({ id: this.blog.id })).domain).toBe(this.www);
      expect(verify.calls.argsFor(0)[0].hostname).toBe(this.www);
      expect(await lookup(this.domain)).toBe(this.blog.id);
    });

    it("is refused when there is no host in it", async function () {
      const result = await post(this.blog.id, { domain: "not a domain!" });

      expect(result.error).toBe("Please enter a valid domain");
      expect(verify).not.toHaveBeenCalled();
      expect((await Blog.get({ id: this.blog.id })).domain).toBe("");
    });

    it("is refused for one of Blot's own subdomains", async function () {
      const result = await post(this.blog.id, {
        domain: "someone." + config.host,
      });

      expect(reason(result)).toMatch(/Do not enter a Blot subdomain/);
      expect(verify).not.toHaveBeenCalled();
      expect((await Blog.get({ id: this.blog.id })).domain).toBe("");
    });

    it("removes the domain when it is emptied, and frees it", async function () {
      await post(this.blog.id, { domain: this.domain });
      // as verify.js stores one: a refused domain always carries the
      // nameservers it found, which the page reads
      session[this.blog.id + ":domainWarning"] = {
        hostname: this.domain,
        nameservers: [],
      };

      const result = await post(this.blog.id, { domain: "  " });

      expect(result).toEqual(
        jasmine.objectContaining({ text: "Domain removed" })
      );
      expect(await lookup(this.domain)).toBeNull();
      expect(await lookup(this.www)).toBeNull();
      expect(session[this.blog.id + ":domainWarning"]).toBeUndefined();

      await post(this.other.id, { domain: this.domain });

      expect(await lookup(this.domain)).toBe(this.other.id);
    });

    // Pending: an IP address passes the host-name pattern, so it is saved as
    // a domain and then fails its DNS check
    xit("is refused for an IP address", async function () {
      const result = await post(this.blog.id, { domain: "203.0.113.10" });

      expect(reason(result)).toBeDefined();
      expect(verify).not.toHaveBeenCalled();
      expect((await Blog.get({ id: this.blog.id })).domain).toBe("");
    });

    // Pending: DNS is asked about the name as typed, which for a name with
    // non-ASCII letters is never found
    xit("is checked in DNS by its punycode name", async function () {
      this.extra.push("xn--maana-pta.test", "www.xn--maana-pta.test");

      await post(this.blog.id, { domain: "mañana.test" });

      expect(verify.calls.argsFor(0)[0].hostname).toBe("xn--maana-pta.test");
    });
  });

  describe("the subdomain on Blot", function () {
    it("moves the host lookup to the new handle", async function () {
      const host = (handle) => handle + "." + config.host;
      const former = this.blog.handle;
      const handle = "renamed" + Date.now();

      this.extra.push(host(handle));

      const result = await post(this.blog.id, { handle });

      expect(result.text).toBe("Updated subdomain on Blot");
      expect(result.url).toBe("/sites/" + handle + "/domain");
      expect(await client.get("handle:" + handle)).toBe(this.blog.id);
      expect(await lookup(host(handle))).toBe(this.blog.id);
      expect(await lookup(host(former))).toBeNull();
    });

    it("can't take another site's handle", async function () {
      const result = await post(this.blog.id, { handle: this.other.handle });
      const host = this.other.handle + "." + config.host;

      expect(result.error).toBeDefined();
      expect(await client.get("handle:" + this.other.handle)).toBe(
        this.other.id
      );
      expect(await lookup(host)).toBe(this.other.id);
      expect((await Blog.get({ id: this.blog.id })).handle).toBe(
        this.blog.handle
      );
    });

    it("leaves a former handle free for another site to take", async function () {
      const former = this.blog.handle;
      const handle = "renamed" + Date.now();

      this.extra.push(handle + "." + config.host);

      await post(this.blog.id, { handle });
      const result = await post(this.other.id, { handle: former });

      expect(result.text).toBe("Updated subdomain on Blot");
      expect(await client.get("handle:" + former)).toBe(this.other.id);
      expect(await lookup(former + "." + config.host)).toBe(this.other.id);
    });
  });
});
