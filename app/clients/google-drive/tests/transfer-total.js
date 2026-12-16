const fs = require("fs");
const vm = require("vm");

// Runs the real sync.js with its collaborators stubbed out, over a folder of
// `count` new files, and records what the walk told the progress bar
function harness(count) {
  const files = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    name: "file" + i + ".txt",
    size: 4,
    mimeType: "text/plain",
    modifiedTime: "2026-01-01T00:00:00Z",
    md5Checksum: "md5-" + i,
  }));
  const events = [];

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
        setApplied: async () => {},
      }),
    },
    "../util/localState": {
      stamp: require("../util/localState").stamp,
      unchanged: async () => null,
      stateOf: async () => ({ size: 1, modified: 1000, sha1: "sha1" }),
    },
    "../util/download": async () => ({ updated: true }),
    "../serviceAccount/createDriveClient": async () => ({
      files: { get: async () => ({ data: { name: "folder" } }) },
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
    "./util/localReaddir": async () => [],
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

  return {
    events,
    run: () =>
      module.exports(
        "blog",
        () => {},
        async (path) => {
          events.push("queue " + path);
        },
        { expectMore: async (n) => events.push("expectMore " + n) }
      ),
  };
}

describe("google-drive sync() tells the progress bar how many paths it will queue", function () {
  it("sets a total equal to the files queued, before the first is queued", async function () {
    const h = harness(25);
    await h.run();

    const queued = h.events.filter((e) => e.startsWith("queue ")).length;
    const expected = h.events
      .filter((e) => e.startsWith("expectMore "))
      .reduce((sum, e) => sum + Number(e.split(" ")[1]), 0);

    expect(queued).toBe(25);
    expect(expected).toBe(25);
    expect(h.events[0]).toBe("expectMore 25");
  });
});
