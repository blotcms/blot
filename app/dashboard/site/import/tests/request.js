describe("import request", function () {
  const email = require("../../../../helper/email");
  const client = require("../../../../models/client");
  const { parseSite } = require("../request");

  global.test.site({ login: true });

  beforeEach(async function () {
    await client.del("import:request:" + this.blog.id);
    spyOn(email, "IMPORT_REQUEST").and.returnValue(Promise.resolve());
  });

  afterEach(async function () {
    await client.del("import:request:" + this.blog.id);
  });

  it("parses the address of a site", function () {
    expect(parseSite("example.com")).toBe("example.com");
    expect(parseSite(" https://www.Example.com/ ")).toBe("www.example.com");
    expect(parseSite("example.substack.com")).toBe("example.substack.com");
    expect(parseSite("http://example.com/blog/?page=2#top")).toBe(
      "example.com/blog"
    );
    expect(() => parseSite("")).toThrow();
    expect(() => parseSite("localhost")).toThrow();
    expect(() => parseSite("127.0.0.1")).toThrow();
    expect(() => parseSite("not a site")).toThrow();
    expect(() => parseSite("https://user:pass@example.com")).toThrow();
  });

  it("reads percent-escapes in an address as the characters they stand for", function () {
    expect(parseSite("exa%6dple.com")).toBe("example.com");
    expect(() => parseSite("127.0.0%2e1")).toThrow();
    expect(() => parseSite("%6cocalhost")).toThrow();
  });

  it("emails the maintainer once a day", async function () {
    const path = `/sites/${this.blog.handle}/import`;

    await this.submit(path, { site: "https://www.example.com/" });

    expect(email.IMPORT_REQUEST).toHaveBeenCalledTimes(1);
    const [uid, locals] = email.IMPORT_REQUEST.calls.mostRecent().args;
    expect(uid).toBe(this.user.uid);
    expect(locals.requestedSite).toBe("www.example.com");
    expect(locals.blogID).toBe(this.blog.id);
    expect(locals.replyTo).toBe(this.user.email);

    const page = await this.text(path);
    expect(page).toContain("We have your request to import");
    expect(page).toContain("www.example.com");

    // A second submit, from a tab opened before the first
    const res = await this.fetch(path + "/request", {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        site: "other.example.com",
        _csrf: this.cookies["__Host-csrf"],
      }).toString(),
    });
    expect(res.status).toBe(302);
    expect(email.IMPORT_REQUEST).toHaveBeenCalledTimes(1);
    expect(await client.get("import:request:" + this.blog.id)).toBe(
      "www.example.com"
    );
  });

  it("lets them try again when the email fails", async function () {
    // Made when called, so no rejection exists before anything awaits it
    email.IMPORT_REQUEST.and.callFake(() => Promise.reject(new Error("down")));

    await this.submit(`/sites/${this.blog.handle}/import`, {
      site: "example.com",
    }).catch(() => {});

    expect(await client.get("import:request:" + this.blog.id)).toBe(null);
  });
});
