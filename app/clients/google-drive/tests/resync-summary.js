const fs = require("fs");
const vm = require("vm");

// Trimmed-down version of the cached-sync.js harness: runs the real sync.js
// in a sandbox with its collaborators stubbed out, so the modifiedDuringWalk
// exclusion (clients/util/modifiedSince) can be exercised against a remote
// file's modifiedTime without touching the filesystem or Google's API.
function harness(files) {
  const local = [];
  const state = {
    files,
    local,
    downloads: [],
    updates: [],
    downloadResult: { updated: true },
    applied: [],
    dirtied: [],
    followUps: [],
  };
  const download = async (blog, drive, path, remote) => {
    state.downloads.push(remote.id);
    if (state.downloadError) throw state.downloadError;
    return state.downloadResult;
  };
  download.CHANGED_DURING_DOWNLOAD = "CHANGED_DURING_DOWNLOAD";

  const stubs = {
    "../../../storage/folder": {
      remove: async () => {},
      mkdir: async () => {},
    },
    "../database": {
      blog: {
        get: async () => ({
          folderId: "folder",
          folderName: "folder",
          serviceAccountId: "service",
        }),
      },
      folder: () => ({
        get: async () => null,
        getByPath: async () => null,
        set: async () => {},
        remove: async () => {},
        getApplied: async () => null,
        setApplied: async (id, applied) => state.applied.push(applied),
      }),
      dirty: {
        add: async (blogID, ids, source) => state.dirtied.push({ ids, source }),
      },
    },
    "./followUps": {
      run: async (blogID) => state.followUps.push(blogID),
    },
    "../util/localState": {
      stamp: require("../util/localState").stamp,
      unchanged: async () => null,
      stateOf: async () => ({ size: 1, modified: 1000, sha1: "sha1" }),
    },
    "../util/download": download,
    "../serviceAccount/createDriveClient": async () => ({
      files: {
        get: async () => ({ data: { name: "folder" } }),
      },
    }),
    "../util/checkWeCanContinue": () => async () => {},
    "../../util/shouldIgnoreFile": () => false,
    "../../util/modifiedSince": require("../../util/modifiedSince"),
    "../../util/resyncProgress": {
      countLocalFiles: async () => 0,
      createProgress: () => ({
        publish() {},
        publishThrottled() {},
        discover() {},
        finish() {},
      }),
    },
    "./util/driveReaddir": async () => files,
    "./util/localReaddir": async () => local,
    "./util/transformDriveItems": require("../sync/util/transformDriveItems"),
    "./util/truncateToSecond": require("../sync/util/truncateToSecond"),
    "./util/limiter": require("../sync/util/limiter"),
    "./util/comparePaths": require("../sync/util/comparePaths"),
  };

  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../sync/sync"), "utf8"), {
    module,
    exports: module.exports,
    console: { log() {}, error() {} },
    require: (name) => (name in stubs ? stubs[name] : require(name)),
  });

  state.run = () =>
    module.exports(
      "blog",
      () => {},
      async (path) => state.updates.push(path)
    );

  return state;
}

describe("google-drive sync() resync summary", function () {
  function file(overrides) {
    return {
      id: "1",
      name: "post.txt",
      size: 4,
      mimeType: "text/plain",
      modifiedTime: "2026-01-01T00:00:00Z",
      md5Checksum: "md5",
      ...overrides,
    };
  }

  const ago = (ms) => new Date(Date.now() - ms).toISOString();

  it("excludes a download modified around or after the walk started from modifiedDuringWalk", async function () {
    // inside the 30s grace period before the walk started
    const h = harness([file({ modifiedTime: ago(3000) })]);

    const summary = await h.run();

    expect(summary.downloaded).toBe(1);
    expect(summary.modifiedDuringWalk).toBe(1);
  });

  it("counts a download modified well before the walk started as a missed change", async function () {
    const h = harness([file({ modifiedTime: ago(60 * 60 * 1000) })]);

    const summary = await h.run();

    expect(summary.downloaded).toBe(1);
    expect(summary.modifiedDuringWalk).toBe(0);
  });

  it("counts a file it could not download, and carries on with the walk", async function () {
    const h = harness([
      file({ id: "1" }),
      file({ id: "2", name: "other.txt" }),
    ]);
    h.downloadError = new Error("download exploded");

    const summary = await h.run();

    expect(h.downloads.sort()).toEqual(["1", "2"]);
    expect(summary.downloaded).toBe(0);
    expect(summary.failed).toBe(2);
    expect(summary.firstError).toBe("/other.txt: download exploded");
  });

  it("does not count a download whose bytes already matched", async function () {
    const h = harness([file({ modifiedTime: ago(60 * 60 * 1000) })]);
    h.downloadResult = {
      updated: false,
      verifiedContent: {
        checksum: "md5",
        sha1: "sha1",
        size: 1,
        modified: 1000,
      },
    };

    const summary = await h.run();

    expect(h.updates.length).toBe(1);
    expect(summary.downloaded).toBe(0);
  });

  it("leaves a file that kept changing while it downloaded to a follow-up, without counting a failure", async function () {
    const h = harness([file({ parents: ["folder"] })]);
    h.downloadError = Object.assign(new Error("Changed in Drive"), {
      code: "CHANGED_DURING_DOWNLOAD",
    });

    const summary = await h.run();

    expect(summary.failed).toBe(0);
    expect(summary.firstError).toBeNull();
    expect(summary.downloaded).toBe(0);
    expect(h.applied).toEqual([]);
    expect(h.dirtied).toEqual([
      { ids: ["folder"], source: "changed-during-download" },
    ]);
    expect(h.followUps).toEqual(["blog"]);
  });

  it("records the newer revision's time when the download met one", async function () {
    const h = harness([file({ modifiedTime: ago(60 * 60 * 1000) })]);
    const newer = ago(1000);
    h.downloadResult = { updated: true, modifiedTime: newer };

    const summary = await h.run();

    expect(summary.downloaded).toBe(1);
    expect(summary.modifiedDuringWalk).toBe(1);
    expect(h.applied[0].modifiedTime).toBe(newer);
  });
});
