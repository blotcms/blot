// The entries Blot builds from a push, read through the entry model, for the
// four changes a sync can find: a file added, updated, renamed or deleted.
// Part of the regression suite for the git client (#2259): these specs only
// use a real git client over HTTP and Blot's models, so they must keep passing
// when the server side is rewritten.
describe("git client sync: entries", function () {
  require("./setup")({ clone: false, client: true, once: true });

  const fs = require("fs-extra");
  const helpers = require("./setup/helpers");
  const folder = require("./setup/folder");

  afterEach(async function () {
    await this.local.expectSynced();
  });

  it("builds an entry for a new file", async function () {
    const path = "/entries/added.txt";
    const unicodePath = "/entries/café ☕.txt";

    await this.local.commitFiles({
      [path]: "# Added\n\nThe body of the added post",
      [unicodePath]: "# Coffee\n\nA post with a path in unicode",
    });
    await this.local.push();

    const entry = await helpers.entry(this.blog.id, path);

    expect(entry).toBeDefined();
    expect(entry.path).toBe(path);
    expect(entry.deleted).toBe(false);
    expect(entry.html).toContain("The body of the added post");

    const unicodeEntry = await helpers.entry(
      this.blog.id,
      unicodePath.normalize()
    );

    expect(unicodeEntry).toBeDefined();
    expect(unicodeEntry.deleted).toBe(false);
    expect(unicodeEntry.html).toContain("A post with a path in unicode");
  });

  it("rebuilds the entry for an updated file", async function () {
    const path = "/entries/updated.txt";

    await this.local.writeAndPush(
      path,
      "# Updated\n\nThe first version of the body"
    );

    const first = await helpers.entry(this.blog.id, path);

    expect(first.html).toContain("The first version of the body");

    await this.local.writeAndPush(
      path,
      "# Updated\n\nThe second version of the body"
    );

    const second = await helpers.entry(this.blog.id, path);

    expect(second.deleted).toBe(false);
    expect(second.html).toContain("The second version of the body");
    expect(second.html).not.toContain("The first version of the body");
  });

  it("drops the entry of a renamed file and builds one at the new path", async function () {
    // The old path sorts before the new one, so a sync finds the removal first
    const path = "/entries/a-before-rename.txt";
    const newPath = "/entries/b-after-rename.txt";

    await this.local.writeAndPush(path, "# Renamed\n\nA post which is renamed");

    const before = await helpers.entry(this.blog.id, path);

    expect(before.deleted).toBe(false);

    await fs.move(this.local.path(path), this.local.path(newPath));
    await this.local.commit("Rename the post");
    await this.local.push();

    const old = await helpers.entry(this.blog.id, path);
    const renamed = await helpers.entry(this.blog.id, newPath);

    expect(old.deleted).toBe(true);
    expect(renamed.deleted).toBe(false);
    expect(renamed.html).toContain("A post which is renamed");

    // Blot recognises the rename: the post keeps its date and its URL
    expect(renamed.created).toBe(before.created);
    expect(renamed.url).toBe(before.url);
  });

  it("marks the entry of a deleted file as deleted", async function () {
    const path = "/entries/deleted.txt";

    await this.local.writeAndPush(path, "# Deleted\n\nA post which is deleted");

    expect((await helpers.entry(this.blog.id, path)).deleted).toBe(false);

    await this.local.remove(path);
    await this.local.commit("Delete the post");
    await this.local.push();

    // The entry stays in the database as a tombstone
    const entry = await helpers.entry(this.blog.id, path);

    expect(entry).toBeDefined();
    expect(entry.deleted).toBe(true);
  });

  // Blot names a file by its path in NFC (storage/folder normalises every
  // path), and git keeps a name in whatever form it was committed. A file
  // pushed with a name in NFD is written, built, changed and removed under its
  // NFC name, so its entry is at the path Blot uses and nothing is left over.
  it("builds, rebuilds and deletes the entry of a file named in NFD under its NFC path", async function () {
    const nfd = "/entries/nfd-cafe\u0301.txt";
    const nfc = nfd.normalize("NFC");

    expect(nfc).not.toBe(nfd);

    await this.local.writeAndPush(
      nfd,
      "# Café\n\nThe first version of the body"
    );

    const names = await folder.names(this.blog.id, "/entries");

    expect(names).toContain("nfd-caf\u00e9.txt");
    expect(names).not.toContain("nfd-cafe\u0301.txt");
    expect((await helpers.blogFile(this, nfc)).toString()).toContain(
      "The first version of the body"
    );

    const first = await helpers.entry(this.blog.id, nfc);

    expect(first).toBeDefined();
    expect(first.path).toBe(nfc);
    expect(first.deleted).toBe(false);
    expect(first.html).toContain("The first version of the body");

    await this.local.writeAndPush(
      nfd,
      "# Café\n\nThe second version of the body"
    );

    expect((await helpers.blogFile(this, nfc)).toString()).toContain(
      "The second version of the body"
    );
    expect((await helpers.entry(this.blog.id, nfc)).html).toContain(
      "The second version of the body"
    );

    await this.local.remove(nfd);
    await this.local.commit("Delete the post named in NFD");
    await this.local.push();

    expect(await helpers.blogHas(this, nfc)).toBe(false);
    // /entries goes too when this was the only file left in it
    expect(await folder.has(this.blog.id, "/entries/nfd-caf\u00e9.txt")).toBe(
      false
    );
    expect((await helpers.entry(this.blog.id, nfc)).deleted).toBe(true);
  });
});
