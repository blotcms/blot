const folder = require("../../../storage/folder");
const localReaddir = require("../sync/util/localReaddir");
const resolveCaseConflicts = require("../../util/resolveCaseConflicts");

// The iCloud client reaches the blog folder through storage/folder. These use
// the real config and a real blog folder.
describe("iCloud client access to the blog folder", function () {
  // Modules first loaded under this spec's fakes are forgotten after each
  // spec, so none keeps a fake for a later spec in the process
  const forgetLoaded = require("../../../../scripts/tests/util/forgetLoaded");
  let forget;
  beforeEach(function () {
    forget = forgetLoaded(require("path").resolve(__dirname, ".."));
  });
  afterEach(function () {
    forget();
  });

  global.test.blog();

  beforeEach(function () {
    spyOn(console, "log");
  });

  it("writes a file and removes it again", async function () {
    const blogID = this.blog.id;

    // write and remove tell the macserver afterwards, which is not tested here
    const mocked = [
      "../sync/util/remoteUpload",
      "../sync/util/remoteDelete",
      "../write",
      "../remove",
    ].map((name) => require.resolve(name));
    const saved = mocked.map((p) => require.cache[p]);

    require(mocked[0]);
    require(mocked[1]);
    require.cache[mocked[0]].exports = async () => {};
    require.cache[mocked[1]].exports = async () => {};
    delete require.cache[mocked[2]];
    delete require.cache[mocked[3]];

    try {
      await require(mocked[2])(blogID, "/posts/a.txt", "hello");
      expect((await folder.read(blogID, "/posts/a.txt")).toString()).toBe(
        "hello"
      );

      await require(mocked[3])(blogID, "/posts");
      expect(await folder.exists(blogID, "/posts")).toBe(false);
    } finally {
      mocked.forEach((p, i) => {
        if (saved[i]) require.cache[p] = saved[i];
        else delete require.cache[p];
      });
    }
  });

  describe("localReaddir", function () {
    it("lists names, directories, file sizes, modified times and hashes, and no size for a directory", async function () {
      await folder.write(this.blog.id, "/a.txt", "hello");
      await folder.mkdir(this.blog.id, "/dir");

      const items = await localReaddir(this.blog.id, "/");

      expect(items).toEqual([
        {
          name: "a.txt",
          isDirectory: false,
          size: 5,
          modified: jasmine.any(Number),
          sha1: "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d",
        },
        {
          name: "dir",
          isDirectory: true,
          size: undefined,
          modified: jasmine.any(Number),
        },
      ]);
    });

    it("gives a placeholder's flags", async function () {
      await folder.writePlaceholder(this.blog.id, "/huge.mov", {
        code: "SYNC_TOO_LARGE",
        size: 10,
        limit: 5,
      });

      const [item] = await localReaddir(this.blog.id, "/");

      expect(item.placeholder).toBe(true);
      expect(item.flags).toEqual([
        jasmine.objectContaining({ code: "SYNC_TOO_LARGE" }),
      ]);
    });

    it("rejects with ENOENT for a missing directory", async function () {
      let error;

      try {
        await localReaddir(this.blog.id, "/missing");
      } catch (err) {
        error = err;
      }

      expect(error && error.code).toBe("ENOENT");
    });
  });

  describe("resolveCaseConflicts", function () {
    it("renames a file which differs only by case from another", async function () {
      await folder.write(this.blog.id, "/Post.txt", "upper");
      await folder.write(this.blog.id, "/post.txt", "lower");

      const updated = [];
      await resolveCaseConflicts(
        this.blog.id,
        () => {},
        async (p) => updated.push(p)
      );

      const names = (await folder.listNames(this.blog.id, "/")).map(
        (e) => e.name
      );

      expect(names.length).toBe(2);
      expect(names.some((name) => name.includes("(conflict)"))).toBe(true);
      expect(updated).toContain("/");
    });

    it("stops with an AbortError when the signal is aborted", async function () {
      await folder.write(this.blog.id, "/Post.txt", "upper");
      await folder.write(this.blog.id, "/post.txt", "lower");

      const signal = { aborted: false };
      const publish = () => {
        signal.aborted = true;
      };
      let error;
      try {
        await resolveCaseConflicts(
          this.blog.id,
          publish,
          async () => {},
          signal
        );
      } catch (e) {
        error = e;
      }

      expect(error && error.name).toBe("AbortError");
      const names = (await folder.listNames(this.blog.id, "/")).map(
        (e) => e.name
      );
      expect(names.some((name) => name.includes("(conflict)"))).toBe(true);
      expect(names.length).toBe(2);
    });

    it("merges directories which differ only by case", async function () {
      await folder.write(this.blog.id, "/Photos/a.jpg", "a");
      await folder.write(this.blog.id, "/photos/b.jpg", "b");
      await folder.write(this.blog.id, "/photos/sub/c.jpg", "c");

      await resolveCaseConflicts(
        this.blog.id,
        () => {},
        async () => {}
      );

      const dirs = (await folder.listNames(this.blog.id, "/")).map(
        (e) => e.name
      );

      expect(dirs.length).toBe(1);

      const kept = "/" + dirs[0];

      expect(
        (await folder.read(this.blog.id, kept + "/a.jpg")).toString()
      ).toBe("a");
      expect(
        (await folder.read(this.blog.id, kept + "/b.jpg")).toString()
      ).toBe("b");
      expect(
        (await folder.read(this.blog.id, kept + "/sub/c.jpg")).toString()
      ).toBe("c");
    });
  });
});
