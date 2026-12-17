// Every page under /sites/:handle loads its site through this, which is what
// keeps an account to its own sites, the offer and cancel pages of a site
// transfer included.
describe("loading a site for the dashboard", function () {
  const Blog = require("../../../models/blog");
  const User = require("../../../models/user");
  const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");

  const loadBlog = loadWithStubs(require.resolve("../load-blog"), {
    "./get-blog-health": async () => {},
  });

  global.test.blog();

  beforeEach(async function () {
    const hash = await User.hashPassword("recipient-password");

    this.stranger = await User.create(
      "load-blog-stranger-" + Date.now() + "@example.com",
      hash,
      {},
      {}
    );
    this.strangerBlog = await Blog.create(this.stranger.uid, {
      handle: "loadblog" + Date.now(),
    });
  });

  afterEach(async function () {
    await Blog.remove(this.strangerBlog.id).catch(() => {});
    await User.remove(this.stranger.uid).catch(() => {});
  });

  // Runs the loader as the dashboard does, as the account with this uid
  async function load(uid, handle) {
    const user = await User.getById(uid);
    const req = { session: {}, user, params: { handle } };
    const res = { locals: { breadcrumbs: { add() {} } } };

    const error = await new Promise((resolve) =>
      loadBlog(req, res, resolve, handle)
    );

    return { req, res, error };
  }

  it("loads a site for its owner", async function () {
    const { req, res, error } = await load(this.user.uid, this.blog.handle);

    expect(error).toBeUndefined();
    expect(req.blog.id).toBe(this.blog.id);
    expect(res.locals.base).toBe("/sites/" + this.blog.handle);
  });

  it("refuses another account that has sites of its own", async function () {
    const { req, error } = await load(this.stranger.uid, this.blog.handle);

    expect(error && error.message).toBe("No blog");
    expect(req.blog).toBeUndefined();
  });

  it("refuses another account without sites", async function () {
    const user = await User.create(
      "load-blog-empty-" + Date.now() + "@example.com",
      await User.hashPassword("another-password"),
      {},
      {}
    );

    try {
      const { req, res, error } = await load(user.uid, this.blog.handle);

      expect(error && error.message).toBe("No blog");
      expect(req.blog).toBeUndefined();
      expect(res.locals.blog).toBeUndefined();

      // A page that names no site still loads, as before
      const page = await load(user.uid, undefined);

      expect(page.error).toBeUndefined();
      expect(page.req.blog).toBeUndefined();
    } finally {
      await User.remove(user.uid);
    }
  });

  it("refuses a handle that no site has", async function () {
    const { error } = await load(this.user.uid, "nosuchsite" + Date.now());

    expect(error && error.message).toBe("No blog");
  });

  it("follows a site to the account it was transferred to", async function () {
    await Blog.transfer(this.blog.id, this.stranger.uid);

    const former = await load(this.user.uid, this.blog.handle);
    const current = await load(this.stranger.uid, this.blog.handle);

    expect(former.req.blog).toBeUndefined();
    expect(current.error).toBeUndefined();
    expect(current.req.blog.id).toBe(this.blog.id);
  });
});
