describe("sync/fix/tag-ghosts", function () {
  const Tags = require("../../../models/tags");
  const Entry = require("../../../models/entry");
  const client = require("../../../models/client");
  const entryKey = require("../../../models/entry/key").entry;
  const fixTagGhosts = require("../tag-ghosts");
  // Resolves to { err, report } instead of rejecting, so a spec can
  // assert on either
  const settle_fixTagGhosts = (...args) =>
    fixTagGhosts(...args).then(
      (report) => ({ err: null, report }),
      (err) => ({ err, report: undefined })
    );

  function fakeMulti() {
    return {
      sRem: jasmine.createSpy("sRem"),
      del: jasmine.createSpy("del"),
      zRem: jasmine.createSpy("zRem"),
      rename: jasmine.createSpy("rename"),
      zAdd: jasmine.createSpy("zAdd"),
      execAsPipeline: jasmine
        .createSpy("execAsPipeline")
        .and.returnValue(Promise.resolve([])),
    };
  }

  // Stubs client.mGet the way tag-ghosts' batched read calls it: one MGET
  // over the requested ids' Redis keys, resolved from a map of
  // id -> stored entry (or omitted/undefined for a missing entry).
  function stubMGet(blogID, entriesByID) {
    spyOn(client, "mGet").and.callFake(function (keys) {
      return Promise.resolve(
        keys.map(function (key) {
          const id = Object.keys(entriesByID).find(function (candidateID) {
            return entryKey(blogID, candidateID) === key;
          });
          const entry = id && entriesByID[id];
          return entry ? JSON.stringify(entry) : null;
        })
      );
    });
  }

  it("propagates an error from Tags.list instead of silently reporting nothing", async function () {
    const listError = new Error("tags.list exploded");

    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      throw listError;
    });
    spyOn(Tags, "get");
    spyOn(client, "multi");

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBe(listError);
    expect(report).toBeUndefined();
    expect(Tags.get).not.toHaveBeenCalled();
  });

  it("does nothing when every tag has entries that all match their stored id", async function () {
    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "chairs" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      return { entryIDs: ["/chair"], prettyTag: "x", total: 0 };
    });
    stubMGet("blog-id", { "/chair": { id: "/chair" } });
    spyOn(client, "multi");

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toEqual([]);
    expect(client.multi).not.toHaveBeenCalled();
  });

  it("deletes a tag with no entries", async function () {
    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "ghost-tag" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      return { entryIDs: [], prettyTag: "x", total: 0 };
    });
    spyOn(client, "mGet");

    const multi = fakeMulti();
    spyOn(client, "multi").and.returnValue(multi);

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toEqual([["EMPTY TAG", { slug: "ghost-tag" }]]);
    expect(client.mGet).not.toHaveBeenCalled();
    expect(multi.sRem).toHaveBeenCalledWith(
      Tags.key.all("blog-id"),
      "ghost-tag"
    );
    expect(multi.del).toHaveBeenCalledWith(
      Tags.key.sortedTag("blog-id", "ghost-tag")
    );
  });

  it("removes an entry id from a tag when the entry no longer exists", async function () {
    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "chairs" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      return { entryIDs: ["/missing-entry"], prettyTag: "x", total: 0 };
    });
    stubMGet("blog-id", {});
    spyOn(Entry, "get").and.callThrough();

    const multi = fakeMulti();
    spyOn(client, "multi").and.returnValue(multi);

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toEqual([["MISSING", "/missing-entry"]]);
    expect(Entry.get).not.toHaveBeenCalled();
    expect(multi.zRem).toHaveBeenCalledWith(
      Tags.key.sortedTag("blog-id", "chairs"),
      "/missing-entry"
    );
  });

  it("re-reads a missing entry for each tag, so one restored mid-run is kept", async function () {
    const stored = {};

    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "first" }, { slug: "second" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      return { entryIDs: ["/restored"], prettyTag: "x", total: 0 };
    });
    stubMGet("blog-id", stored);

    const multi = fakeMulti();
    // A concurrent sync restores the entry right after the first tag's prune.
    multi.execAsPipeline.and.callFake(async function () {
      stored["/restored"] = { id: "/restored" };
      return [];
    });
    spyOn(client, "multi").and.returnValue(multi);

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toEqual([["MISSING", "/restored"]]);
    expect(client.mGet.calls.count()).toBe(2);
    expect(multi.zRem.calls.count()).toBe(1);
    expect(multi.zRem).toHaveBeenCalledWith(
      Tags.key.sortedTag("blog-id", "first"),
      "/restored"
    );
  });

  it("re-keys an entry stored under a stale id within a tag", async function () {
    const entry = { id: "/new-path", dateStamp: 1234 };

    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "chairs" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      return { entryIDs: ["/old-path"], prettyTag: "x", total: 0 };
    });
    // The batched read sees the mismatch (stored id != requested id)
    // first; the check then re-fetches the full entry via Entry.get only
    // for this one mismatched id.
    stubMGet("blog-id", { "/old-path": entry });
    spyOn(Entry, "get").and.callFake(function (_blogID, entryID) {
      expect(entryID).toBe("/old-path");
      return Promise.resolve(entry);
    });
    spyOn(Entry, "set").and.callFake(async function (blogID, id, updatedEntry) {
      expect(id).toBe("/new-path");
      expect(updatedEntry).toBe(entry);
    });

    const multi = fakeMulti();
    spyOn(client, "multi").and.returnValue(multi);

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toEqual([["MISMATCH", "/old-path", "/new-path"]]);
    expect(multi.rename).toHaveBeenCalledWith(
      Tags.key.entry("blog-id", "/old-path"),
      Tags.key.entry("blog-id", "/new-path")
    );
    expect(multi.zRem).toHaveBeenCalledWith(
      Tags.key.sortedTag("blog-id", "chairs"),
      "/old-path"
    );
    expect(multi.zAdd).toHaveBeenCalledWith(
      Tags.key.sortedTag("blog-id", "chairs"),
      { score: 1234, value: "/new-path" }
    );
    expect(Entry.set).toHaveBeenCalled();
  });

  it("propagates transaction rejections for empty-tag cleanup", async function () {
    const execError = new Error("exec exploded");

    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "ghost-tag" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      return { entryIDs: [], prettyTag: "x", total: 0 };
    });
    spyOn(client, "mGet");

    const multi = {
      sRem: jasmine.createSpy("sRem"),
      del: jasmine.createSpy("del"),
      execAsPipeline: jasmine
        .createSpy("execAsPipeline")
        .and.callFake(() => Promise.reject(execError)),
    };

    spyOn(client, "multi").and.returnValue(multi);

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBe(execError);
    expect(report).toBeUndefined();
    expect(client.multi).toHaveBeenCalled();
    expect(multi.sRem).toHaveBeenCalled();
    expect(multi.del).toHaveBeenCalled();
  });

  it("fetches an entry referenced by several tags from Redis only once", async function () {
    spyOn(Tags, "list").and.callFake(async function (_blogID) {
      return [{ slug: "chairs" }, { slug: "furniture" }, { slug: "sale" }];
    });
    spyOn(Tags, "get").and.callFake(async function () {
      // The same entry, "/chair", is a member of all three tags.
      return { entryIDs: ["/chair"], prettyTag: "x", total: 0 };
    });
    stubMGet("blog-id", { "/chair": { id: "/chair" } });
    spyOn(client, "multi");

    const { err, report } = await settle_fixTagGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toEqual([]);
    // One MGET batch call total for the whole run, not one per tag.
    expect(client.mGet.calls.count()).toBe(1);
    expect(client.mGet.calls.argsFor(0)[0]).toEqual([
      entryKey("blog-id", "/chair"),
    ]);
  });

  it("rejects when called without a callback and Tags.list fails", async function () {
    const listError = new Error("tags.list exploded");
    let rejection;

    spyOn(Tags, "list").and.callFake(async function () {
      throw listError;
    });

    try {
      await fixTagGhosts({ id: "blog-id" });
    } catch (err) {
      rejection = err;
    }

    expect(rejection).toBe(listError);
  });
});
