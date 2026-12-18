const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");
const { SimpleError } = require("redis");
const { isRedisUnavailableError } = require("../../../helper/redisUnavailable");

// What a sync does about the commit Blot last applied, which it records in
// Redis: it moves only once every path has been processed, so whatever
// interrupts a sync (Redis being unavailable, a crash) leaves the next sync
// to apply the same paths again.
describe("Git sync when Redis is unavailable", function () {
  let updates;
  let built;
  let released;
  let failing;
  let logs;
  let applied;
  let writes;
  let readError;
  let writeError;
  let master;
  let emptyDiff;
  let crash;
  let materialized;
  let materializeError;
  let expected;
  let reconcile;
  let retrySet;
  let retryError;

  // The commits the store has
  const known = ["old", "new"];
  const EMPTY_TREE = "nothing";
  const unavailable = () =>
    new SimpleError("NOREPLICAS Not enough good replicas to write.");

  beforeEach(function () {
    updates = [];
    built = [];
    released = 0;
    failing = {};
    logs = [];
    applied = "old";
    writes = 0;
    readError = null;
    reconcile = async () => [];
    retrySet = [];
    retryError = null;
    writeError = null;
    master = "old";
    emptyDiff = false;
    crash = null;
    materialized = [];
    materializeError = null;
    expected = [];
  });

  // Loads a module of the git client in a context of its own, with some of
  // what it requires replaced
  function load(file, stubs) {
    return loadWithStubs(require.resolve(file), stubs);
  }

  // Runs sync.js and served/sync.js with the store, the materializer and the
  // database faked. A push moves master in the store from "old" to "new",
  // which changes a.txt and b.txt.
  async function run({ push }) {
    if (push) master = "new";

    const served = load("../served/sync", {
      "../database": {
        getApplied: async () => {
          if (readError) throw readError;
          return applied;
        },
        setApplied: async (id, commit) => {
          if (writeError) throw writeError;
          writes++;
          applied = commit;
        },
        getRetry: async () => retrySet.slice(),
        addRetry: async (id, paths) => {
          retrySet = Array.from(new Set(retrySet.concat(paths)));
        },
        setRetry: async (id, paths) => {
          if (writeError) throw writeError;
          retrySet = paths.slice();
        },
      },
      "../store/manifest": {
        read: async () => ({ refs: { "refs/heads/master": master } }),
        isEmpty: () => false,
      },
      "../store/reader": () => ({
        read: async (oid) => {
          if (known.includes(oid)) return { type: "commit" };
          throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
        },
      }),
      "./materialize": Object.assign(
        async ({ from, to, retry = [] }) => {
          materialized.push([from, to]);
          if (materializeError) throw materializeError;
          // The paths reconcile found, retried in a second run
          if (from === to) {
            if (retryError) throw retryError;
            return retry.slice();
          }
          return (emptyDiff ? [] : ["a.txt", "b.txt"]).concat(retry);
        },
        { EMPTY_TREE }
      ),
      "./context": { storeFor: () => ({}), cache: () => ({}) },
      // The folder has nothing master lacks, unless a spec says otherwise
      "./reconcile": (options) => reconcile(options),
    });

    return new Promise((resolve) => {
      const sync = load("../sync", {
        "../../sync": async (id, fn) => {
          try {
            return await fn({
              log(message) {
                logs.push(message);
              },
              // Nothing is built by the sync itself: the paths are queued
              async update(path) {
                built.push(path);
              },
              // The progress bar's total
              async expect(total) {
                expected.push(total);
              },
              async queue(path) {
                updates.push(path);
                // A crash never settles
                if (crash === path) {
                  resolve("crashed");
                  return new Promise(() => {});
                }
                if (failing[path]) throw failing[path];
              },
            });
          } finally {
            released++;
          }
        },
        "./served/sync": served,
        // The blog is on git, so the sync goes ahead
        "../../models/blog": {
          get: async () => ({ id: "test", client: "git" }),
        },
      });

      sync("test", "test").then(() => resolve(null), resolve);
    });
  }

  it("applies the paths Redis refused on the next sync, even with no new push", async function () {
    failing["b.txt"] = unavailable();

    const error = await run({ push: true });

    expect(isRedisUnavailableError(error)).toBe(true);
    expect(released).toBe(1);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("old");
    expect(writes).toBe(0);

    // The freeze is over and nothing was pushed since
    failing = {};
    updates = [];

    expect(await run({ push: false })).toBe(null);
    expect(released).toBe(2);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("applies the paths of an interrupted sync on the next sync, after a crash", async function () {
    crash = "b.txt";

    expect(await run({ push: true })).toBe("crashed");
    expect(applied).toBe("old");

    crash = null;
    updates = [];

    expect(await run({ push: false })).toBe(null);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("applies the paths of an earlier push along with a later one", async function () {
    failing["a.txt"] = unavailable();
    expect(isRedisUnavailableError(await run({ push: true }))).toBe(true);

    failing = {};
    updates = [];

    // The next push is compared with what was applied
    expect(await run({ push: true })).toBe(null);
    expect(materialized.pop()).toEqual(["old", "new"]);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("fails rather than treat an unreadable commit as a missing one", async function () {
    readError = unavailable();

    const error = await run({ push: true });

    expect(isRedisUnavailableError(error)).toBe(true);
    expect(released).toBe(1);
    expect(updates).toEqual([]);
    expect(writes).toBe(0);
  });

  it("fails if Redis will not take the commit, and applies the paths again", async function () {
    writeError = unavailable();

    expect(isRedisUnavailableError(await run({ push: true }))).toBe(true);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("old");

    writeError = null;
    updates = [];

    expect(await run({ push: false })).toBe(null);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("queues the changed paths and records the commit before they are built", async function () {
    expect(await run({ push: true })).toBe(null);

    // Queued in order (sync/buildQueue builds them after the sync)
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(built).toEqual([]);
    expect(applied).toBe("new");
  });

  it("tells the progress bar how many paths are coming before it queues them", async function () {
    expect(await run({ push: true })).toBe(null);
    expect(expected).toEqual([2]);
  });

  it("keeps going past other errors, and records the commit", async function () {
    spyOn(console, "log");
    failing["a.txt"] = new Error("this file is broken");

    expect(await run({ push: true })).toBe(null);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("compares from nothing when no commit is recorded", async function () {
    applied = null;

    expect(await run({ push: true })).toBe(null);
    expect(materialized).toEqual([[EMPTY_TREE, "new"]]);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("starts from nothing again if a sync from nothing was interrupted", async function () {
    applied = null;
    failing["b.txt"] = unavailable();

    expect(isRedisUnavailableError(await run({ push: true }))).toBe(true);
    expect(applied).toBe(EMPTY_TREE);

    failing = {};
    updates = [];
    materialized = [];

    expect(await run({ push: false })).toBe(null);
    expect(materialized).toEqual([[EMPTY_TREE, "new"]]);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("records the files master lacks before removing them, so a failed removal leaves them to the next sync", async function () {
    applied = null;
    reconcile = async () => ["gone.txt", "other.txt"];
    // The removals fail part way
    retryError = new Error("Could not remove other.txt");

    const error = await run({ push: true });

    expect(error && error.message).toBe("Could not remove other.txt");
    expect(retrySet.sort()).toEqual(["gone.txt", "other.txt"]);
    expect(applied).toBe(EMPTY_TREE);

    // The next sync starts from nothing again with them still to retry, and
    // queues them
    retryError = null;
    reconcile = async () => [];
    updates = [];

    expect(await run({ push: false })).toBe(null);
    expect(updates).toEqual(["a.txt", "b.txt", "gone.txt", "other.txt"]);
    expect(retrySet).toEqual([]);
    expect(applied).toBe("new");
  });

  it("removes and queues the files master lacks", async function () {
    applied = null;
    reconcile = async () => ["gone.txt"];

    expect(await run({ push: true })).toBe(null);
    expect(materialized).toEqual([
      [EMPTY_TREE, "new"],
      ["new", "new"],
    ]);
    expect(updates).toEqual(["a.txt", "b.txt", "gone.txt"]);
    expect(retrySet).toEqual([]);
  });

  it("compares from nothing when the store has lost the recorded commit", async function () {
    applied = "gone";

    expect(await run({ push: true })).toBe(null);
    expect(materialized).toEqual([[EMPTY_TREE, "new"]]);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
    expect(logs.join("\n")).toContain("gone is not in the store");
  });

  it("fails, and keeps the recorded commit, if the blog folder cannot be updated", async function () {
    materializeError = new Error("disk full");

    const error = await run({ push: true });

    expect(error.message).toBe("disk full");
    expect(released).toBe(1);
    expect(updates).toEqual([]);
    expect(applied).toBe("old");

    materializeError = null;
    materialized = [];

    expect(await run({ push: false })).toBe(null);
    expect(materialized).toEqual([["old", "new"]]);
    expect(updates).toEqual(["a.txt", "b.txt"]);
    expect(applied).toBe("new");
  });

  it("does nothing, and writes nothing, when the recorded commit is master", async function () {
    applied = "new";
    master = "new";

    expect(await run({ push: false })).toBe(null);
    expect(updates).toEqual([]);
    expect(materialized).toEqual([]);
    expect(writes).toBe(0);
  });

  it("records the new commit when it changes no paths", async function () {
    emptyDiff = true;

    expect(await run({ push: true })).toBe(null);
    expect(updates).toEqual([]);
    expect(applied).toBe("new");
  });
});
