describe("blog server vhosts", function () {
  const vhosts = require("../middleware/vhosts");
  const config = require("../../config");

  it("extracts a blot domain", function (done) {
    const ctx = this;
    const host = this.blog.handle + "." + config.host;

    this.url("http://" + host);

    vhosts(this.req, this.res, function (err) {
      expect(err).not.toBeDefined();
      expect(ctx.req.originalHost).toEqual(host);
      expect(ctx.req.blog).toEqual(jasmine.any(Object));
      done();
    });
  });

  // Resolves with whichever of res.redirect and next vhosts calls, for a
  // request over https to host and path
  function run(ctx, host, path) {
    ctx.req.get = () => host;
    ctx.req.originalUrl = path || "/";
    ctx.req.protocol = "https";

    return new Promise((resolve) => {
      ctx.res.redirect.and.callFake(resolve);
      vhosts(ctx.req, ctx.res, resolve);
    });
  }

  it("moves an old-style preview of one of Blot's templates to its preview-of host", async function () {
    await run(
      this,
      "preview.default." + this.blog.handle + "." + config.host,
      "/a?b=1"
    );

    expect(this.res.redirect).toHaveBeenCalledWith(
      301,
      "https://preview-of-default-on-" +
        this.blog.handle +
        "." +
        config.host +
        "/a?b=1"
    );
  });

  it("moves an old-style preview of the user's template to its preview-of host", async function () {
    await run(
      this,
      "preview.my.default." + this.blog.handle + "." + config.host
    );

    expect(this.res.redirect).toHaveBeenCalledWith(
      301,
      "https://preview-of-my-default-on-" +
        this.blog.handle +
        "." +
        config.host +
        "/"
    );
  });

  it("serves a preview-of host", async function () {
    const err = await run(
      this,
      "preview-of-default-on-" + this.blog.handle + "." + config.host
    );

    expect(err).not.toBeDefined();
    expect(this.res.redirect).not.toHaveBeenCalled();
    expect(this.req.preview).toEqual(true);
    expect(this.req.blog.template).toEqual("SITE:default");
  });

  it("serves a template whose name is too long for a preview host", async function () {
    const Template = require("../../models/template");
    const name = "空想测试";
    await Template.create(this.blog.id, name, {});

    const id = Template.makeID(this.blog.id, name);
    const subdomain = Template.previewSubdomain(id, this.blog.handle);
    const err = await run(this, subdomain + "." + config.host);

    expect(subdomain.length).toBeLessThan(64);
    expect(err).not.toBeDefined();
    expect(this.req.blog.template).toEqual(id);
  });

  it("moves any other subdomain ending in the handle to the site's own host", async function () {
    for (const prefix of ["x.", "a.b.", "www.", "x-"]) {
      this.res.redirect.calls.reset();
      await run(this, prefix + this.blog.handle + "." + config.host, "/page");

      expect(this.res.redirect)
        .withContext(prefix)
        .toHaveBeenCalledWith(
          301,
          "https://" + this.blog.handle + "." + config.host + "/page"
        );
    }
  });

  it("leaves the site's own host alone", async function () {
    const err = await run(this, this.blog.handle + "." + config.host);

    expect(err).not.toBeDefined();
    expect(this.res.redirect).not.toHaveBeenCalled();
  });

  it("works as expected", function () {
    expect(function () {
      const assert = require("assert");
      const {
        isSubdomain,
        extractHandle,
        extractPreviewTemplate,
      } = require("../middleware/vhosts");
      assert(isSubdomain("david." + config.host));
      assert(isSubdomain("a.b.c.d.e.f.g." + config.host));

      assert.equal(isSubdomain(config.host), false);
      assert.equal(isSubdomain("d.BLOG.im"), false);
      assert.equal(isSubdomain("google.com"), false);
      assert.equal(isSubdomain("...blot.im.."), false);
      assert.equal(isSubdomain("." + config.host), false);
      assert.equal(isSubdomain(""), false);

      assert.equal(extractHandle("david." + config.host), "david");
      assert.equal(
        extractHandle("preview.my.theme.david." + config.host),
        "david"
      );
      assert.equal(extractHandle("david.merfield." + config.host), "merfield");
      assert.equal(extractHandle("david.merfield.google.com"), "");

      assert.equal(extractPreviewTemplate("foo.david." + config.host), false);
      assert.equal(extractPreviewTemplate("david." + config.host), false);
      assert.equal(extractPreviewTemplate(config.host), false);
      assert.equal(extractPreviewTemplate(""), false);
      assert.equal(extractPreviewTemplate("google.com"), false);
      assert.equal(extractPreviewTemplate("preview." + config.host), false);
      assert.equal(
        extractPreviewTemplate("preview.david." + config.host),
        false
      );
      assert.equal(
        extractPreviewTemplate("preview.this.david.blot.com"),
        false
      );
      assert.equal(
        extractPreviewTemplate("this.preview.my.foo.david." + config.host),
        false
      );

      assert.deepEqual(
        extractPreviewTemplate("preview.foo.david." + config.host),
        "SITE:foo"
      );
      assert.deepEqual(
        extractPreviewTemplate("preview.my.foo.david." + config.host),
        "undefined:foo"
      );
      assert.deepEqual(
        extractPreviewTemplate("preview-of-foo-on-david." + config.host),
        "SITE:foo"
      );
      assert.deepEqual(
        extractPreviewTemplate(
          "preview-of-my-notes-on-design-on-david." + config.host,
          "blog_1"
        ),
        "blog_1:notes-on-design"
      );
    }).not.toThrow();
  });

  it("returns an error when the request has no host header", function (done) {
    this.req.get = function () {
      return undefined;
    };

    vhosts(this.req, this.res, function (err) {
      expect(err).toBeDefined();
      expect(err.code).toEqual("ENOENT");
      done();
    });
  });

  it("returns an error when no blog matches the host", function (done) {
    this.url("http://this-handle-does-not-exist." + config.host);

    vhosts(this.req, this.res, function (err) {
      expect(err).toBeDefined();
      expect(err.code).toEqual("ENOENT");
      done();
    });
  });

  it("returns an error when the blog is disabled", async function () {
    await this.blog.update({ isDisabled: true });
    this.url("http://" + this.blog.handle + "." + config.host);

    await new Promise((resolve) => {
      vhosts(this.req, this.res, function (err) {
        expect(err).toBeDefined();
        expect(err.code).toEqual("ENOENT");
        resolve();
      });
    });
  });

  // Note: blog.isUnpaid is checked alongside isDisabled below, but nothing
  // in the codebase ever sets that field on a Blog object (only on User -
  // see app/models/user/extend.js) - flagged separately as a likely dead
  // branch rather than tested here as if it worked.

  it("redirects the www variant of a custom domain to the apex", async function () {
    // A real, non-blot domain - the blog id itself contains characters
    // (e.g. underscores) that aren't valid in a domain name.
    const domain =
      "example-" + Math.random().toString(36).slice(2, 10) + ".com";

    await this.blog.update({ domain: domain });
    this.url("http://www." + domain);
    // Use https here so blog.forceSSL's http->https redirect (defaults to
    // true - see models/blog/defaults.js) doesn't take precedence over the
    // www->apex redirect this test is targeting; a real browser already on
    // https://www.<domain> hits exactly this path.
    this.req.protocol = "https";

    // vhosts() responds directly via res.redirect() for this branch and
    // never calls the `next` callback, so resolve on whichever fires.
    await new Promise((resolve) => {
      this.res.redirect.and.callFake(resolve);
      vhosts(this.req, this.res, resolve);
    });

    // Express's res.redirect(url) hard-codes 302 regardless of any prior
    // res.status() call, so the permanent-redirect status must be passed
    // to redirect() itself - assert the call shape that actually works.
    expect(this.res.redirect).toHaveBeenCalledWith(
      301,
      "https://" + domain + "/"
    );
  });

  it("redirects http to https when the blog has forceSSL enabled", async function () {
    await this.blog.update({ forceSSL: true });
    this.url("http://" + this.blog.handle + "." + config.host);
    this.req.protocol = "http";

    // vhosts() responds directly via res.redirect() for this branch and
    // never calls the `next` callback, so resolve on whichever fires.
    await new Promise((resolve) => {
      this.res.redirect.and.callFake(resolve);
      vhosts(this.req, this.res, resolve);
    });

    expect(this.res.redirect).toHaveBeenCalledWith(
      301,
      "https://" + this.blog.handle + "." + config.host + "/"
    );
  });

  it("does not force an https redirect when the request comes via Cloudflare", async function () {
    await this.blog.update({ forceSSL: true });
    this.url("http://" + this.blog.handle + "." + config.host);
    this.req.protocol = "http";
    this.req.headers = { "cf-connecting-ip": "1.2.3.4" };

    await new Promise((resolve, reject) => {
      vhosts(this.req, this.res, function (err) {
        if (err) return reject(err);
        resolve();
      });
    });

    expect(this.res.redirect).not.toHaveBeenCalled();
  });

  global.test.blog();

  beforeEach(function () {
    const ctx = this;

    ctx.url = function (url) {
      ctx.url = require("url").parse(url);
    };

    ctx.req = {
      get: function () {
        return ctx.url.hostname;
      },
      log: function () {},
      url: ctx.url.pathname,
      originalUrl: "/",
      protocol: ctx.url.protocol,
    };

    ctx.res = {
      set: function () {},
      removeHeader: function () {},
      status: jasmine.createSpy("status").and.callFake(function () {
        return ctx.res;
      }),
      redirect: jasmine.createSpy("redirect"),
    };
  });
});
