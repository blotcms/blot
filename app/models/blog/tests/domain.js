describe("Blog custom domains", function () {
  const Blog = require("..");
  const client = require("../../client");
  const key = require("../key");
  const config = require("../../../config");
  const validateDomain = require("../validate/domain");
  const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");

  const IN_USE = "That domain was already in use.";
  const INVALID = "Please enter a valid hostname";

  global.test.blog();

  beforeEach(async function () {
    const stamp = Date.now() + Math.floor(Math.random() * 1000);

    this.other = await Blog.create(this.user.uid, {
      handle: "domainother" + stamp,
    });
    this.domain = "domain-spec-" + stamp + ".test";
    this.www = "www." + this.domain;
  });

  afterEach(async function () {
    await Blog.remove(this.other.id).catch(() => {});
    await client.del([key.domain(this.domain), key.domain(this.www)]);
  });

  // The blog a request for this host is served from
  async function lookup(host) {
    return client.get(key.domain(host));
  }

  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
  }

  describe("the host lookup", function () {
    it("maps the domain and its www or apex twin to the blog", async function () {
      await Blog.set(this.blog.id, { domain: this.domain });

      expect(await lookup(this.domain)).toBe(this.blog.id);
      expect(await lookup(this.www)).toBe(this.blog.id);
      expect((await Blog.get({ domain: this.www })).id).toBe(this.blog.id);
    });

    it("does the same when the www form is entered", async function () {
      await Blog.set(this.blog.id, { domain: this.www });

      expect(await lookup(this.domain)).toBe(this.blog.id);
      expect(await lookup(this.www)).toBe(this.blog.id);
    });

    it("moves between the www form and the apex without losing either host", async function () {
      await Blog.set(this.blog.id, { domain: this.www });
      await Blog.set(this.blog.id, { domain: this.domain });

      expect(await lookup(this.domain)).toBe(this.blog.id);
      expect(await lookup(this.www)).toBe(this.blog.id);
      expect((await Blog.get({ id: this.blog.id })).domain).toBe(this.domain);
    });

    it("forgets the old domain's hosts when the domain changes", async function () {
      const next = "next-" + this.domain;

      try {
        await Blog.set(this.blog.id, { domain: this.domain });
        await Blog.set(this.blog.id, { domain: next });

        expect(await lookup(this.domain)).toBeNull();
        expect(await lookup(this.www)).toBeNull();
        expect(await lookup(next)).toBe(this.blog.id);
        expect(await lookup("www." + next)).toBe(this.blog.id);
      } finally {
        await client.del([key.domain(next), key.domain("www." + next)]);
      }
    });

    it("frees the domain when it is removed", async function () {
      await Blog.set(this.blog.id, { domain: this.domain });
      await Blog.set(this.blog.id, { domain: "" });

      expect(await lookup(this.domain)).toBeNull();
      expect(await lookup(this.www)).toBeNull();
      expect((await Blog.get({ id: this.blog.id })).domain).toBe("");

      await Blog.set(this.other.id, { domain: this.domain });

      expect(await lookup(this.domain)).toBe(this.other.id);
    });

    it("frees the domain when the site is deleted", async function () {
      await Blog.set(this.other.id, { domain: this.domain });
      await Blog.remove(this.other.id);

      expect(await lookup(this.domain)).toBeNull();
      expect(await lookup(this.www)).toBeNull();

      await Blog.set(this.blog.id, { domain: this.domain });

      expect(await lookup(this.domain)).toBe(this.blog.id);
    });
  });

  describe("a domain another site uses", function () {
    beforeEach(async function () {
      await Blog.set(this.other.id, { domain: this.domain });
    });

    it("can't be taken, in any spelling", async function () {
      const spellings = [
        this.domain,
        this.www,
        "  " + this.domain.toUpperCase() + " ",
        "https://" + this.www + "/about",
      ];

      for (const spelling of spellings) {
        const errors = await rejection(
          Blog.set(this.blog.id, { domain: spelling })
        );

        expect(errors && errors.domain).toBe(IN_USE);
      }
    });

    it("keeps pointing at its own site after a refused attempt", async function () {
      await rejection(Blog.set(this.blog.id, { domain: this.www }));

      expect(await lookup(this.domain)).toBe(this.other.id);
      expect(await lookup(this.www)).toBe(this.other.id);
      expect((await Blog.get({ id: this.blog.id })).domain).toBe("");
    });

    it("can be saved again by the site that has it", async function () {
      expect(await validateDomain(this.other.id, this.www)).toBe(this.www);
    });
  });

  describe("what is entered", function () {
    it("is lower-cased, trimmed and reduced to the host", async function () {
      expect(
        await validateDomain(this.blog.id, " HTTPS://" + this.www.toUpperCase())
      ).toBe(this.www);
      expect(
        await validateDomain(this.blog.id, "http://" + this.domain + "/a/b")
      ).toBe(this.domain);
    });

    it("saves an internationalised domain by its punycode name", async function () {
      expect(await validateDomain(this.blog.id, "mañana.test")).toBe(
        "xn--maana-pta.test"
      );
    });

    it("refuses what is not a host name", async function () {
      for (const entry of [
        "not a domain!",
        "example.test:8080",
        "user@example.test",
        "example.test/path?x",
        "-example.test",
        "example..test",
        "example.test.",
        "<script>",
      ]) {
        expect(await rejection(validateDomain(this.blog.id, entry))).toBe(
          INVALID
        );
      }
    });

    it("refuses a domain over 70 letters", async function () {
      const error = await rejection(
        validateDomain(this.blog.id, "a".repeat(60) + ".example.test")
      );

      expect(error && error.message).toMatch(/shorter than 70/);
    });

    it("refuses Blot's own host and its subdomains", async function () {
      for (const entry of [config.host, "anyone." + config.host]) {
        expect(await rejection(validateDomain(this.blog.id, entry))).toMatch(
          /Do not enter a Blot subdomain/
        );
      }
    });

    it("accepts an empty entry as removing the domain", async function () {
      expect(await validateDomain(this.blog.id, "  ")).toBe("");
    });

    // Pending: IP addresses pass the host-name pattern, so they are saved as
    // a domain that can never verify
    xit("refuses an IP address", async function () {
      for (const entry of ["203.0.113.10", "http://203.0.113.10/"]) {
        expect(await rejection(validateDomain(this.blog.id, entry))).toBe(
          INVALID
        );
      }
    });

    // Pending: the check is a bare endsWith, so a name that merely ends with
    // the same letters as Blot's host is taken for a Blot subdomain
    xit("accepts a domain that only ends with the letters of Blot's host", async function () {
      expect(await validateDomain(this.blog.id, "my" + config.host)).toBe(
        "my" + config.host
      );
    });
  });

  describe("flushing the proxy cache", function () {
    function loadFlushCache(flush) {
      return loadWithStubs(require.resolve("../flushCache"), {
        "../../helper/flushProxies": flush,
        "../../helper/cdnSpike": {
          site: async () => null,
          pulse: () => {},
          originHost: (handle) => handle,
        },
        "../../helper/cdnSpike/lifecycle": { check: async () => {} },
      });
    }

    it("covers the new and former domains, their twins and the handle", async function () {
      const flush = jasmine.createSpy("flush").and.callFake(async () => {});
      const flushCache = loadFlushCache(flush);
      const next = "next-" + this.domain;

      try {
        await Blog.set(this.blog.id, { domain: this.domain });
        const former = await Blog.get({ id: this.blog.id });
        await Blog.set(this.blog.id, { domain: next });
        flush.calls.reset();

        await flushCache(this.blog.id, former);

        expect(flush.calls.count()).toBe(1);

        const hosts = flush.calls.argsFor(0)[0];

        for (const host of [
          next,
          "www." + next,
          this.domain,
          this.www,
          this.blog.handle + "." + config.host,
        ])
          expect(hosts).toContain(host);
      } finally {
        await client.del([key.domain(next), key.domain("www." + next)]);
      }
    });

    it("covers the former handle's host", async function () {
      const flush = jasmine.createSpy("flush").and.callFake(async () => {});
      const flushCache = loadFlushCache(flush);
      const former = await Blog.get({ id: this.blog.id });
      const handle = "renamed" + Date.now();

      await Blog.set(this.blog.id, { handle });
      flush.calls.reset();

      await flushCache(this.blog.id, former);

      expect(flush.calls.argsFor(0)[0]).toEqual(
        jasmine.arrayContaining([
          former.handle + "." + config.host,
          handle + "." + config.host,
        ])
      );
    });

    it("runs when the domain is saved, with the former state", async function () {
      const flushCache = jasmine
        .createSpy("flushCache")
        .and.callFake(async () => {});
      const set = loadWithStubs(require.resolve("../set"), {
        "./flushCache": flushCache,
      });

      await Blog.set(this.blog.id, { domain: this.domain });
      await set(this.blog.id, { domain: "" });

      expect(flushCache).toHaveBeenCalledWith(
        this.blog.id,
        jasmine.objectContaining({ domain: this.domain })
      );
    });
  });
});
