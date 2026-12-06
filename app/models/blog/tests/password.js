describe("Blog.password", function () {
  const password = require("../password");
  const get = require("../get");
  const key = require("../key");
  const extend = require("../extend");
  const client = require("models/client");
  const collect = require("export/collect");

  global.test.blog();

  it("stores a scrypt hash, never the password", async function () {
    await password.set(this.blog.id, "correct horse");

    const stored = await client.get(key.password(this.blog.id));

    expect(stored).toMatch(/^scrypt\$\d+\$\d+\$\d+\$[^$]+\$[^$]+$/);
    expect(stored).not.toContain("correct horse");
  });

  it("checks the password", async function () {
    await password.set(this.blog.id, "correct horse");

    expect(await password.check(this.blog.id, "correct horse")).toBe(true);
    expect(await password.check(this.blog.id, "Correct horse")).toBe(false);
    expect(await password.check(this.blog.id, "")).toBe(false);
  });

  it("refuses an empty password and one over the limit", async function () {
    const empty = await password.set(this.blog.id, "").catch((e) => e);
    const long = await password
      .set(this.blog.id, "a".repeat(password.MAX_LENGTH + 1))
      .catch((e) => e);

    expect(empty.code).toBe("EMPTY");
    expect(long.code).toBe("TOO_LONG");
    expect(await client.get(key.password(this.blog.id))).toBe(null);
    expect(password.isProtected(await get({ id: this.blog.id }))).toBe(false);
  });

  it("accepts a one-character password", async function () {
    await password.set(this.blog.id, "x");

    expect(await password.check(this.blog.id, "x")).toBe(true);
  });

  it("protects the site and gives it a token", async function () {
    expect(password.isProtected(await get({ id: this.blog.id }))).toBe(false);
    expect(password.token(await get({ id: this.blog.id }))).toBe("");

    await password.set(this.blog.id, "secret");

    const blog = await get({ id: this.blog.id });

    expect(password.isProtected(blog)).toBe(true);
    expect(password.allows(blog, password.token(blog))).toBe(true);
    expect(password.allows(blog, "nope")).toBe(false);
    expect(password.allows(blog, undefined)).toBe(false);
    expect(password.tokenHash(blog)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("signs everyone out when the password changes", async function () {
    await password.set(this.blog.id, "first");
    const before = await get({ id: this.blog.id });

    await password.set(this.blog.id, "second");
    const after = await get({ id: this.blog.id });

    expect(password.allows(after, password.token(before))).toBe(false);
    expect(await password.check(this.blog.id, "first")).toBe(false);
    expect(await password.check(this.blog.id, "second")).toBe(true);
  });

  it("signs everyone out and keeps the password", async function () {
    await password.set(this.blog.id, "secret");
    const before = await get({ id: this.blog.id });

    await password.signOutEveryone(this.blog.id);
    const after = await get({ id: this.blog.id });

    expect(password.isProtected(after)).toBe(true);
    expect(password.allows(after, password.token(before))).toBe(false);
    expect(await password.check(this.blog.id, "secret")).toBe(true);
  });

  it("does nothing to sign out of a public site", async function () {
    await password.signOutEveryone(this.blog.id);

    expect(password.isProtected(await get({ id: this.blog.id }))).toBe(false);
  });

  it("turns protection off", async function () {
    await password.set(this.blog.id, "secret");
    await password.clear(this.blog.id);

    const blog = await get({ id: this.blog.id });

    expect(password.isProtected(blog)).toBe(false);
    expect(password.token(blog)).toBe("");
    expect(await client.get(key.password(this.blog.id))).toBe(null);
    expect(await password.check(this.blog.id, "secret")).toBe(false);
  });

  it("keeps the hash off the blog, its template locals and its export", async function () {
    await password.set(this.blog.id, "secret");

    const stored = await client.get(key.password(this.blog.id));
    const blog = await get({ id: this.blog.id });
    const extended = extend(await get({ id: this.blog.id }));
    const exported = await collect(this.blog.id);

    for (const value of [blog, extended, exported]) {
      expect(JSON.stringify(value)).not.toContain(stored);
    }

    expect(extended.locals.accessVersion).toBeUndefined();
    expect(exported.settings.accessVersion).toBeUndefined();
  });

  it("verifies only well-formed hashes", async function () {
    expect(await password.verify("a", "")).toBe(false);
    expect(await password.verify("a", "bcrypt$1$2$3$4$5")).toBe(false);
    expect(await password.verify("a", "scrypt$0$8$1$c2FsdA==$aGFzaA==")).toBe(
      false
    );
    expect(await password.verify("a", await password.hash("a"))).toBe(true);
  });
});
