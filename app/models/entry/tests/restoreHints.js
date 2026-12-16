describe("entry restore hints", function () {
  require("./setup")();

  const restoreHints = require("../restoreHints");
  const { hashEntrySource } = require("../../../build");

  const CREATED = Date.UTC(2015, 4, 1, 12, 0, 0);
  const UPDATED = Date.UTC(2016, 6, 2, 9, 30, 0);

  it("gives a new undated entry the guid and dates it had before", async function () {
    const contents = "# Restored\n\nHello";
    const contentHash = await sourceHash(this.blog, "/post.txt", contents);

    await restoreHints.set(this.blog.id, {
      "/post.txt": {
        guid: "entry_restored",
        created: CREATED,
        updated: UPDATED,
        contentHash,
      },
    });

    const entry = await this.set("/post.txt", contents);

    expect(entry.guid).toBe("entry_restored");
    expect(entry.created).toBe(CREATED);
    expect(entry.dateStamp).toBe(CREATED);
    expect(entry.updated).toBe(UPDATED);
  });

  it("keeps a date from the entry's metadata", async function () {
    await restoreHints.set(this.blog.id, {
      "/dated.txt": { guid: "entry_dated", created: CREATED },
    });

    const entry = await this.set(
      "/dated.txt",
      "Date: 2020-01-02\n\n# Dated\n\nHello"
    );

    expect(entry.guid).toBe("entry_dated");
    expect(entry.created).toBe(CREATED);
    expect(entry.dateStamp).not.toBe(CREATED);
    expect(new Date(entry.dateStamp).getUTCFullYear()).toBe(2020);
  });

  it("doesn't carry 'updated' over when the file has changed", async function () {
    await restoreHints.set(this.blog.id, {
      "/post.txt": {
        guid: "entry_changed",
        created: CREATED,
        updated: UPDATED,
        contentHash: "not the hash of this file",
      },
    });

    const entry = await this.set("/post.txt", "# Changed\n\nHello");

    expect(entry.guid).toBe("entry_changed");
    expect(entry.updated).not.toBe(UPDATED);
  });

  it("never changes an entry which already exists", async function () {
    const before = await this.set("/post.txt", "# Existing\n\nHello");

    await restoreHints.set(this.blog.id, {
      "/post.txt": { guid: "entry_other", created: CREATED },
    });

    const after = await this.set("/post.txt", "# Existing\n\nHello again");

    expect(after.guid).toBe(before.guid);
    expect(after.created).toBe(before.created);
  });

  it("matches paths as entries do, and skips hints without a guid or created", async function () {
    const stored = await restoreHints.set(this.blog.id, {
      "Folder/post.txt": { guid: "entry_folder", created: CREATED },
      "/no-guid.txt": { created: CREATED },
      "/no-created.txt": { guid: "entry_x" },
    });

    expect(stored).toBe(1);
    expect(await restoreHints.get(this.blog.id, "/Folder/post.txt")).toEqual({
      guid: "entry_folder",
      created: CREATED,
    });
    expect(await restoreHints.get(this.blog.id, "/no-guid.txt")).toBe(
      undefined
    );

    const entry = await this.set("/Folder/post.txt", "# In a folder");
    expect(entry.guid).toBe("entry_folder");
  });

  it("is gone once dropped", async function () {
    await restoreHints.set(this.blog.id, {
      "/post.txt": { guid: "entry_dropped", created: CREATED },
    });
    await restoreHints.drop(this.blog.id);

    const entry = await this.set("/post.txt", "# Dropped");
    expect(entry.guid).not.toBe("entry_dropped");
  });

  // The contentHash build will compute for a file with these contents
  async function sourceHash(blog, path, contents) {
    const folder = require("../../../storage/folder");
    await folder.write(blog.id, path, contents);
    const hash = await hashEntrySource(blog, [path]);
    await folder.remove(blog.id, path);
    return hash;
  }
});
