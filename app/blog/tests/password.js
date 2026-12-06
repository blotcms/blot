describe("password protected sites", function () {
  require("./util/setup")();

  const Blog = require("models/blog");
  const client = require("models/client");

  const form = (fields) => ({
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

  // Mustache escapes "/" in attributes, which browsers read back as "/"
  const attr = (value) => value.replace(/\//g, "&#x2F;");

  const cookieFrom = (res) =>
    (res.headers.get("set-cookie") || "").split(";")[0];

  beforeEach(async function () {
    const attempts = await client.keys(
      Blog.key.password(this.blog.id) + ":attempts:*"
    );
    if (attempts.length) await client.del(attempts);
    await Blog.password.clear(this.blog.id);
  });

  afterEach(async function () {
    await Blog.password.clear(this.blog.id);
  });

  it("leaves a public site as it was", async function () {
    const res = await this.get("/");

    expect(res.status).toEqual(200);
    expect(res.headers.get("blot-access")).toBe(null);
    expect(res.headers.get("x-robots-tag")).toBe(null);
  });

  it("asks a visitor without the cookie for the password", async function () {
    await Blog.password.set(this.blog.id, "secret");

    for (const path of ["/", "/page/2", "/missing", "/feed.rss"]) {
      const res = await this.get(path, { redirect: "manual" });
      const body = await res.text();

      expect(res.status).withContext(path).toEqual(401);
      expect(res.headers.get("www-authenticate")).toEqual("Blot-Password");
      expect(res.headers.get("cache-control")).toEqual("no-store");
      // never marked: the proxy must not store the form under the page's URL
      expect(res.headers.get("blot-access")).toBe(null);
      expect(body).toContain('action="/__blot/password"');
      expect(body).toContain('name="password"');
      expect(body).toContain('value="' + attr(path) + '"');
    }
  });

  it("lets a visitor in with the right password", async function () {
    await Blog.password.set(this.blog.id, "secret");

    const login = await this.get(
      "/__blot/password",
      form({ password: "secret", then: "/missing?x=1" })
    );

    expect(login.status).toEqual(303);
    expect(login.headers.get("location")).toEqual("/missing?x=1");

    const setCookie = login.headers.get("set-cookie");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=2592000");

    const blog = await Blog.get({ id: this.blog.id });
    const res = await this.get("/", { headers: { Cookie: cookieFrom(login) } });

    expect(res.status).toEqual(200);
    expect(res.headers.get("blot-access")).toEqual(
      Blog.password.tokenHash(blog)
    );
    expect(res.headers.get("x-robots-tag")).toEqual("noindex");

    // a 404 is marked too, since the proxy caches it
    const missing = await this.get("/missing", {
      headers: { Cookie: cookieFrom(login) },
    });

    expect(missing.status).toEqual(404);
    expect(missing.headers.get("blot-access")).toEqual(
      Blog.password.tokenHash(blog)
    );
  });

  it("shows the form again for a wrong password", async function () {
    await Blog.password.set(this.blog.id, "secret");

    const res = await this.get("/__blot/password", form({ password: "nope" }));
    const body = await res.text();

    expect(res.status).toEqual(401);
    expect(res.headers.get("set-cookie")).toBe(null);
    expect(body).toContain("That password isn't right");
  });

  it("never sends a visitor to another host", async function () {
    await Blog.password.set(this.blog.id, "secret");

    for (const then of [
      "//example.com/",
      "/\\example.com",
      "https://example.com",
      "/.//example.com/x",
      "/..//example.com",
      "/%2e//example.com",
      "",
    ]) {
      const res = await this.get(
        "/__blot/password",
        form({ password: "secret", then })
      );

      expect(res.status).withContext(then).toEqual(303);
      expect(res.headers.get("location"))
        .withContext(then)
        .not.toMatch(/^\/\/|^[a-z]+:/i);
    }
  });

  it("lets a visitor in when another site planted a cookie first", async function () {
    await Blog.password.set(this.blog.id, "secret");

    const login = await this.get(
      "/__blot/password",
      form({ password: "secret" })
    );

    const res = await this.get("/", {
      headers: { Cookie: "blot_access=junk; " + cookieFrom(login) },
    });

    expect(res.status).toEqual(200);
  });

  it("stops letting in an old cookie once the password changes", async function () {
    await Blog.password.set(this.blog.id, "first");

    const login = await this.get(
      "/__blot/password",
      form({ password: "first" })
    );

    await Blog.password.set(this.blog.id, "second");

    const res = await this.get("/", { headers: { Cookie: cookieFrom(login) } });

    expect(res.status).toEqual(401);
  });

  it("stops letting anyone in once everyone is signed out", async function () {
    await Blog.password.set(this.blog.id, "secret");

    const login = await this.get(
      "/__blot/password",
      form({ password: "secret" })
    );

    await Blog.password.signOutEveryone(this.blog.id);

    const res = await this.get("/", { headers: { Cookie: cookieFrom(login) } });

    expect(res.status).toEqual(401);
  });

  it("answers robots.txt and /verify the same for everyone", async function () {
    await Blog.password.set(this.blog.id, "secret");

    const robots = await this.get("/robots.txt");

    expect(robots.status).toEqual(200);
    expect(await robots.text()).toEqual("User-agent: *\nDisallow: /");
    expect(robots.headers.get("blot-access")).toBe(null);

    // Only the verification endpoints themselves: anything else under
    // /verify/ is part of the site
    for (const path of ["/verify/anything", "/verify/discover/x"]) {
      const res = await this.get(path);
      expect(res.status).withContext(path).toEqual(401);
    }

    const verify = await this.get("/verify/discover");

    expect(verify.status).toEqual(200);
    expect(await verify.json()).toEqual({ inDiscover: false });
    expect(verify.headers.get("blot-access")).toBe(null);
  });

  it("uses the template's own password.html", async function () {
    await this.template({
      "password.html":
        '<p>Custom</p>{{#password.wrong}}<p>Wrong</p>{{/password.wrong}}<input name="then" value="{{password.then}}">',
    });
    await Blog.password.set(this.blog.id, "secret");

    const res = await this.get("/a");
    const body = await res.text();

    expect(res.status).toEqual(401);
    expect(body).toContain("<p>Custom</p>");
    expect(body).toContain('value="' + attr("/a") + '"');

    const wrong = await this.get(
      "/__blot/password",
      form({ password: "nope" })
    );

    expect(wrong.status).toEqual(401);
    expect(await wrong.text()).toContain("<p>Wrong</p>");
  });

  it("limits attempts", async function () {
    await Blog.password.set(this.blog.id, "secret");

    let res;

    for (let i = 0; i < 11; i++) {
      res = await this.get("/__blot/password", form({ password: "nope" }));
    }

    expect(res.status).toEqual(429);
    expect(await res.text()).toContain("Too many attempts");

    // the right password waits for the window too
    res = await this.get("/__blot/password", form({ password: "secret" }));

    expect(res.status).toEqual(429);
  });
});
