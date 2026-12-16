describe("folder path helper and listing route", function () {
  const folder = require("../../../storage/folder");
  const folderPath = require("../folder-path");
  const folderList = require("../../site/folder-list");

  // A blog folder with /Posts, /Posts/2024 and a file called /about.txt
  beforeEach(function () {
    const dirs = { "/Posts": ["2024", ".hidden"], "/Posts/2024": [] };

    spyOn(folder, "resolveCaseInsensitive").and.callFake(
      async (blogID, path) => {
        const found = Object.keys(dirs)
          .concat(["/about.txt"])
          .find((key) => key.toLowerCase() === path.toLowerCase());
        if (!found) throw new folder.NotFoundError("No path: " + path);
        return found;
      }
    );
    spyOn(folder, "stat").and.callFake(async (blogID, path) => ({
      isDirectory: path in dirs,
    }));
    spyOn(folder, "list").and.callFake(async (blogID, dir) => ({
      entries: dirs[dir].map((name) => ({ name, isDirectory: true })),
      cursor: null,
    }));
  });

  describe("normalize", function () {
    it("adds a leading slash and drops the trailing one", function () {
      expect(folderPath.normalize("Posts/")).toBe("/Posts");
      expect(folderPath.normalize("//Posts//2024/")).toBe("/Posts/2024");
      expect(folderPath.normalize("/Posts/./2024")).toBe("/Posts/2024");
      expect(folderPath.normalize("/")).toBe("/");
    });

    it("refuses .. and non-strings", function () {
      expect(folderPath.normalize("/a/../b")).toBe(null);
      expect(folderPath.normalize("..")).toBe(null);
      expect(folderPath.normalize("/a\\..\\b")).toBe(null);
      expect(folderPath.normalize("/a/\u0000")).toBe(null);
      expect(folderPath.normalize(undefined)).toBe(null);
      expect(folderPath.normalize({})).toBe(null);
    });

    it("keeps names which only contain dots", function () {
      expect(folderPath.normalize("/a..b/...")).toBe("/a..b/...");
    });
  });

  describe("find", function () {
    it("spells the path as it is stored", async function () {
      expect(await folderPath.find("blog_1", "/posts/2024")).toBe(
        "/Posts/2024"
      );
    });

    it("finds the root without a lookup", async function () {
      expect(await folderPath.find("blog_1", "/")).toBe("/");
      expect(folder.resolveCaseInsensitive).not.toHaveBeenCalled();
    });

    it("is null for a missing path or a file", async function () {
      expect(await folderPath.find("blog_1", "/Nope")).toBe(null);
      expect(await folderPath.find("blog_1", "/about.txt")).toBe(null);
    });
  });

  describe("directories", function () {
    it("lists directories one level down, without dotfiles", async function () {
      expect(await folderPath.directories("blog_1", "/Posts")).toEqual([
        "2024",
      ]);
    });
  });

  describe("folder list route", function () {
    async function list(query) {
      const req = { blog: { id: "blog_1" }, query };
      const res = {
        set: jasmine.createSpy("set"),
        status: jasmine.createSpy("status").and.callFake(() => res),
        json: jasmine.createSpy("json"),
      };
      const next = jasmine.createSpy("next");

      await folderList(req, res, next);

      return { res, next };
    }

    it("lists the directories one level down, without dotfiles", async function () {
      const { res } = await list({ path: "/Posts/" });

      expect(res.json).toHaveBeenCalledWith({
        path: "/Posts",
        exists: true,
        directories: ["2024"],
      });
    });

    it("answers for a folder which doesn't exist", async function () {
      const { res } = await list({ path: "/Nope" });

      expect(res.json).toHaveBeenCalledWith({
        path: "/Nope",
        exists: false,
        directories: [],
      });
      expect(folder.list).not.toHaveBeenCalled();
    });

    it("refuses ..", async function () {
      const { res } = await list({ path: "/Posts/../.." });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(folder.resolveCaseInsensitive).not.toHaveBeenCalled();
    });

    it("lists the root without a lookup", async function () {
      folder.list.and.callFake(async () => ({
        entries: [
          { name: "Posts", isDirectory: true },
          { name: "a.txt", isDirectory: false },
        ],
        cursor: null,
      }));

      const { res } = await list({});

      expect(res.json).toHaveBeenCalledWith({
        path: "/",
        exists: true,
        directories: ["Posts"],
      });
    });
  });
});
