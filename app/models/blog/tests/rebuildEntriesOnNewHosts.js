describe("Blog.set rebuilds entries linking to a new handle or domain", function () {
  const Blog = require("..");
  const Entry = require("../../entry");
  const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");
  const client = require("../../client");
  const pendingRebuilds = require("../../../sync/pendingRebuilds");

  // The blog forks SITE:blog when it is created, and only a forked template
  // has a CDN manifest to rebuild. Each test process starts with an empty
  // Redis, so build the global templates here rather than rely on an
  // earlier spec in the same process having done it.
  global.test.templates();
  global.test.blog();

  const getEntry = (blogID, path) => Entry.get(blogID, path);

  const setBlog = (blogID, updates) => Blog.set(blogID, updates);

  // Blog.set rebuilds in the background, so wait for the result (within
  // the spec's own timeout, below).
  const waitFor = async (check) => {
    const end = Date.now() + 10000;

    while (Date.now() < end) {
      if (await check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return false;
  };

  // Plain links rather than images: the image cache plugin would claim
  // (and try to fetch) an image before folderAssets sees it.
  beforeEach(async function () {
    await this.blog.write({ path: "/doc.pdf", content: "PDF" });
    await this.blog.write({
      path: "/linked.txt",
      content: "Link: /linked\n\n[A](https://new.example.com/doc.pdf)",
    });
    await this.blog.write({
      path: "/other.txt",
      content: "Link: /other\n\n[A](https://other.example.org/doc.pdf)",
    });
    await this.blog.rebuild();
  });

  it("bakes links on a newly added domain, leaving other hosts alone", async function () {
    const linked = await getEntry(this.blog.id, "/linked.txt");

    // The domain isn't the blog's yet, so it is just another host.
    expect(linked.html).toContain("https://new.example.com/doc.pdf");
    expect(linked.html).not.toContain(BLOT_CDN_TOKEN);

    await setBlog(this.blog.id, { domain: "new.example.com" });

    const rebuilt = await waitFor(async () => {
      const entry = await getEntry(this.blog.id, "/linked.txt");
      return !!entry && entry.html.indexOf(BLOT_CDN_TOKEN) > -1;
    });

    expect(rebuilt).toBe(true);

    const other = await getEntry(this.blog.id, "/other.txt");

    expect(other.html).toContain("https://other.example.org/doc.pdf");
    expect(other.html).not.toContain(BLOT_CDN_TOKEN);
  }, 20000);

  afterEach(async function () {
    await pendingRebuilds.alarm.cancel(this.blog.id);
    await client.del([
      pendingRebuilds.pendingKey(this.blog.id),
      pendingRebuilds.runningKey(this.blog.id),
      pendingRebuilds.attemptsKey(this.blog.id),
    ]);
  });

  it("does nothing when the new hosts aren't in any entry", async function () {
    const before = await getEntry(this.blog.id, "/linked.txt");

    await setBlog(this.blog.id, { domain: "unused.example.com" });
    await waitFor(
      async () => !(await pendingRebuilds.pending(this.blog.id)).length
    );

    const after = await getEntry(this.blog.id, "/linked.txt");

    expect(after.html).toEqual(before.html);
  });

  it("records the rebuild, which a later process resumes", async function () {
    // The process is killed after saving the change: it records the work
    // but never starts it
    spyOn(pendingRebuilds, "request").and.callFake((blogID, flags) =>
      pendingRebuilds.queue(blogID, flags)
    );

    await setBlog(this.blog.id, { domain: "new.example.com" });

    const flags = await pendingRebuilds.pending(this.blog.id);

    expect(flags).toContain("host:new.example.com");

    // Only a template of the blog's own has a manifest to update, and the
    // test blog has none when copying the default template fails
    const { template } = await Blog.get({ id: this.blog.id });
    if (template && template.indexOf(this.blog.id + ":") === 0)
      expect(flags).toContain("manifest");

    const waiting = await getEntry(this.blog.id, "/linked.txt");
    expect(waiting.html).not.toContain(BLOT_CDN_TOKEN);

    // After the restart the alarm runs it
    await pendingRebuilds.run(this.blog.id);

    const rebuilt = await getEntry(this.blog.id, "/linked.txt");

    expect(rebuilt.html).toContain(BLOT_CDN_TOKEN);
    expect(await pendingRebuilds.pending(this.blog.id)).toEqual([]);
  }, 20000);
});
