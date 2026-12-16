describe("Blog.set rebuilds entries linking to a new handle or domain", function () {
  const Blog = require("models/blog");
  const Entry = require("models/entry");
  const BLOT_CDN_TOKEN = require("blog/render/replaceFolderLinks/cdnToken");
  const rebuildEntriesOnNewHosts = require("../rebuildEntriesOnNewHosts");

  global.test.blog();

  const getEntry = (blogID, path) => Entry.get(blogID, path);

  const getBlog = (blogID) => Blog.get({ id: blogID });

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

  it("does nothing when the new hosts aren't in any entry", async function () {
    const former = await getBlog(this.blog.id);
    const before = await getEntry(this.blog.id, "/linked.txt");

    await setBlog(this.blog.id, { domain: "unused.example.com" });
    await rebuildEntriesOnNewHosts(this.blog.id, former);

    const after = await getEntry(this.blog.id, "/linked.txt");

    expect(after.html).toEqual(before.html);
  });
});
