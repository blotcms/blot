const crypto = require("crypto");
const folder = require("../../../../storage/folder");

const fetchPath =
  require.resolve("../../util/rateLimitedFetchWithRetriesAndTimeout");
const downloadPath = require.resolve("../util/download");
const localReaddir = require("../util/localReaddir");

describe("icloud download", function () {
  const originalFetch = require.cache[fetchPath];
  let blogID;

  const load = (body) => {
    require.cache[fetchPath] = {
      id: fetchPath,
      filename: fetchPath,
      loaded: true,
      exports: async () => Buffer.from(body),
    };
    delete require.cache[downloadPath];
    return require(downloadPath);
  };

  const localEntry = async (name) =>
    (await localReaddir(blogID, "/")).find((entry) => entry.name === name);

  beforeEach(function () {
    blogID = `icloud-download-${Date.now()}-${crypto.randomInt(10000)}`;
  });

  afterEach(async function () {
    if (originalFetch) require.cache[fetchPath] = originalFetch;
    else delete require.cache[fetchPath];
    delete require.cache[downloadPath];
    await folder.removeAll(blogID);
  });

  it("writes new bytes and says they changed", async function () {
    await folder.write(blogID, "/a.md", "Old");
    const download = load("New");

    const changed = await download(blogID, "/a.md", {
      local: await localEntry("a.md"),
    });

    expect(changed).toBe(true);
    expect((await folder.read(blogID, "/a.md")).toString()).toBe("New");
  });

  it("writes a file Blot has no copy of", async function () {
    const download = load("New");
    expect(await download(blogID, "/a.md")).toBe(true);
    expect((await folder.read(blogID, "/a.md")).toString()).toBe("New");
  });

  it("says the bytes Blot already has are unchanged, and moves its copy's time on with its flags kept", async function () {
    await folder.write(blogID, "/a.md", "Same", {
      flags: [{ code: "SYNC_FAILED", error: "earlier" }],
    });
    const before = await localEntry("a.md");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const download = load("Same");

    const changed = await download(blogID, "/a.md", { local: before });

    const after = await localEntry("a.md");
    expect(changed).toBe(false);
    expect(after.modified).toBeGreaterThan(before.modified);
    expect(after.sha1).toBe(before.sha1);
    expect(after.flags).toEqual(before.flags);
  });

  it("replaces a placeholder with a file which is really empty", async function () {
    await folder.writePlaceholder(blogID, "/huge.mov", {
      code: "SYNC_TOO_LARGE",
      size: 10,
      limit: 5,
    });
    const download = load("");

    const changed = await download(blogID, "/huge.mov", {
      local: await localEntry("huge.mov"),
    });

    expect(changed).toBe(true);
    expect(await folder.isPlaceholder(blogID, "/huge.mov")).toBe(false);
  });
});
