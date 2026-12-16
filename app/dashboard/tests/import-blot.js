describe("restoring a Blot export from the dashboard", function () {
  global.test.site({ login: true });

  const crypto = require("crypto");
  const Blog = require("../../models/blog");
  const Entry = require("../../models/entry");
  const folder = require("../../storage/folder");
  const exportJob = require("../../export/job");
  const restoreJob = require("../../export/restore/job");
  const imports = require("../../export/imports");
  const s3 = require("../../storage/s3");

  // The page's CSRF token, which the upload's requests carry
  async function token(context, path) {
    const page = await context.text(path);
    return page.match(/name="_csrf" value="([^"]+)"/)[1];
  }

  async function post(context, path, fields) {
    const body = new FormData();
    for (const name in fields) body.append(name, fields[name]);
    return context.fetch(path, { method: "POST", body });
  }

  beforeEach(async function () {
    this.base = `/sites/${this.blog.handle}/import/blot`;

    // Another site of the same person, with something to restore
    this.source = await Blog.create(this.user.uid, {
      handle: "src" + crypto.randomBytes(6).toString("hex"),
    });
    await folder.write(this.source.id, "/post.txt", "# From the export");
    const queued = await exportJob.start(this.source.id, {});
    await exportJob.alarm.cancel(this.source.id + ":" + queued.id);
    await exportJob.run(this.source.id + ":" + queued.id);
    this.sourceExport = await exportJob.get(this.source.id, queued.id);
  });

  afterEach(async function () {
    await exportJob.removeAll(this.source.id);
    await Blog.remove(this.source.id).catch(() => {});
    await restoreJob.alarm.cancel(this.blog.id);
  });

  // A PayPal subscription with room for more sites, so creating one charges
  // nothing, shaped as models/user/extend reads it
  function activePayPal() {
    const plans = require("../../models/plans");
    return {
      id: "I-TEST",
      status: "ACTIVE",
      quantity: "10",
      plan_id: plans.current("month").paypal[0] || "P-TEST",
      start_time: new Date().toISOString(),
      billing_info: {
        next_billing_time: new Date(
          Date.now() + 30 * 24 * 60 * 60 * 1000
        ).toISOString(),
      },
    };
  }

  async function restoreAndRun(context, reviewPath) {
    const review = await context.text(reviewPath);
    expect(review).toContain("Restore into this site");

    const res = await post(context, reviewPath + "/restore", {
      _csrf: await token(context, reviewPath),
    });
    expect(res.status).toBeLessThan(400);

    // What the alarm does in whichever process claims it
    await restoreJob.alarm.cancel(context.blog.id);
    await restoreJob.run(context.blog.id);
  }

  it("restores an export of another of the person's sites", async function () {
    const res = await post(this, this.base + "/from-export", {
      _csrf: await token(this, this.base),
      blogID: this.source.id,
      exportID: this.sourceExport.id,
    });

    expect(res.status).toBeLessThan(400);
    const reviewPath = new URL(res.url).pathname;

    await restoreAndRun(this, reviewPath);

    expect(await Entry.get(this.blog.id, "/post.txt")).toBeDefined();

    const page = await this.text(this.base + "/restore");
    expect(page).toContain("Your site has been restored");
  }, 30000);

  it("takes an upload a piece at a time", async function () {
    const zip = await s3.get(
      exportJob.objectKey(this.source.id, this.sourceExport.id)
    );
    const bytes = Buffer.from(await zip.Body.transformToByteArray());
    const csrf = await token(this, this.base);

    const begun = await post(this, this.base + "/uploads", {
      _csrf: csrf,
      name: "export.zip",
      size: String(bytes.length),
    });
    const upload = await begun.json();
    expect(upload.parts).toBe(1);

    const part = await post(this, `${this.base}/uploads/${upload.id}/parts/1`, {
      _csrf: csrf,
      piece: new Blob([bytes]),
    });
    expect(part.status).toBe(200);

    const completed = await post(
      this,
      `${this.base}/uploads/${upload.id}/complete`,
      { _csrf: csrf }
    );
    const { url } = await completed.json();
    expect(url).toBe(`${this.base}/${upload.id}`);

    await restoreAndRun(this, url);
    expect(await Entry.get(this.blog.id, "/post.txt")).toBeDefined();
  }, 30000);

  it("refuses a piece of the wrong size", async function () {
    const csrf = await token(this, this.base);
    const begun = await post(this, this.base + "/uploads", {
      _csrf: csrf,
      name: "export.zip",
      size: String(imports.PART_SIZE + 10),
    });
    const upload = await begun.json();

    const part = await post(this, `${this.base}/uploads/${upload.id}/parts/1`, {
      _csrf: csrf,
      piece: new Blob([Buffer.from("too small")]),
    });

    expect(part.status).toBe(400);
  });

  it("offers a new site instead when this one has files", async function () {
    await folder.write(this.blog.id, "/existing.txt", "hi");

    const res = await post(this, this.base + "/from-export", {
      _csrf: await token(this, this.base),
      blogID: this.source.id,
      exportID: this.sourceExport.id,
    });
    const reviewPath = new URL(res.url).pathname;
    const review = await this.text(reviewPath);

    expect(review).not.toContain("Restore into this site");
    expect(review).toContain("already has files");
  }, 30000);

  it("creates a new site from the export when this one has files", async function () {
    const User = require("../../models/user");
    const cheerio = require("cheerio");

    await User.set(this.user.uid, { paypal: activePayPal() });
    await folder.write(this.blog.id, "/existing.txt", "hi");

    const res = await post(this, this.base + "/from-export", {
      _csrf: await token(this, this.base),
      blogID: this.source.id,
      exportID: this.sourceExport.id,
    });
    const review = await this.text(new URL(res.url).pathname);
    const $ = cheerio.load(review);
    const form = $('form[action="/sites/account/create-site"]');

    expect(form.find("button").text()).toContain("Create a new site");
    expect(review).toContain(
      "Would you like to create a new site using this import?"
    );

    const fields = {};
    form.find("input[type=hidden]").each(function () {
      fields[$(this).attr("name")] = $(this).attr("value");
    });

    const created = await post(this, "/sites/account/create-site", fields);
    const landed = new URL(created.url).pathname;
    expect(landed).toMatch(/^\/sites\/[^/]+\/import\/blot\/restore$/);

    const user = await User.getById(this.user.uid);
    const newBlogID = user.blogs.find(
      (id) => id !== this.blog.id && id !== this.source.id
    );
    expect(newBlogID).toBeDefined();

    try {
      await restoreJob.alarm.cancel(newBlogID);
      await restoreJob.run(newBlogID);

      expect(await Entry.get(newBlogID, "/post.txt")).toBeDefined();
      expect(await Entry.get(this.blog.id, "/post.txt")).toBeUndefined();
      expect((await restoreJob.get(newBlogID)).state).toBe("done");
    } finally {
      await Blog.remove(newBlogID).catch(() => {});
    }
  }, 30000);

  it("creates the new site when the export's title makes a long handle that is taken", async function () {
    const User = require("../../models/user");
    const title = "a".repeat(68);
    const handleFromTitle = require("../account/util/handleFromTitle");

    await User.set(this.user.uid, { paypal: activePayPal() });
    // The source site has the handle the title makes
    await Blog.set(this.source.id, { handle: handleFromTitle(title) });
    expect((await Blog.get({ id: this.source.id })).handle).toBe(
      handleFromTitle(title)
    );

    const created = await post(this, "/sites/account/create-site", {
      _csrf: await token(this, "/sites/account/create-site"),
      title,
    });
    expect(created.status).toBeLessThan(400);

    const user = await User.getById(this.user.uid);
    const newBlogID = user.blogs.find(
      (id) => id !== this.blog.id && id !== this.source.id
    );

    try {
      expect(newBlogID).toBeDefined();
      const blog = await Blog.get({ id: newBlogID });
      expect(blog.handle.length).toBeLessThan(71);
    } finally {
      if (newBlogID) await Blog.remove(newBlogID).catch(() => {});
    }
  });

  it("doesn't restore into a site created later without asking", async function () {
    const User = require("../../models/user");

    await User.set(this.user.uid, { paypal: activePayPal() });

    const created = await post(this, "/sites/account/create-site", {
      _csrf: await token(this, "/sites/account/create-site"),
      title: "Plain site",
    });
    expect(created.status).toBeLessThan(400);

    const user = await User.getById(this.user.uid);
    const newBlogID = user.blogs.find(
      (id) => id !== this.blog.id && id !== this.source.id
    );

    try {
      expect(await restoreJob.get(newBlogID)).toBe(null);
    } finally {
      await Blog.remove(newBlogID).catch(() => {});
    }
  });

  it("doesn't use an export of a site the person doesn't own", async function () {
    const res = await post(this, this.base + "/from-export", {
      _csrf: await token(this, this.base),
      blogID: "blog_" + "0".repeat(32),
      exportID: this.sourceExport.id,
    });

    expect(res.status).toBe(404);
  });
});
