describe("sync losing its folder lock", function () {
  const sync = require("../index");
  const lock = require("../lock");
  const client = require("../../models/client");
  const storage = require("../../storage/folder");
  const assets = require("../../storage/assets");
  const Entry = require("../../models/entry");
  const readOnly = require("../../helper/readOnly");

  global.test.timeout(60 * 1000);

  global.test.blog();

  let uncaught;
  const onUncaught = (err) => uncaught.push(err);

  beforeEach(async function () {
    await readOnly.disable();
    spyOn(console, "error").and.callThrough();
    uncaught = [];
    process.on("uncaughtException", onUncaught);
  });

  afterEach(function () {
    process.removeListener("uncaughtException", onUncaught);
  });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function aborted(signal) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(signal.reason);
      signal.addEventListener("abort", () => resolve(signal.reason));
    });
  }

  function logged(label) {
    return console.error.calls
      .allArgs()
      .some((args) => args.some((arg) => String(arg).includes(label)));
  }

  async function attempt(fn) {
    try {
      await fn();
    } catch (err) {
      return err;
    }
    return null;
  }

  it("aborts the sync and refuses its writes, without crashing the process", async function () {
    const blogID = this.blog.id;
    let reason, writeError, entryError, assetError, updateError;

    await attempt(() =>
      sync(blogID, async function (folder) {
        // The lease lapses without a seize, as when the heartbeat stalls,
        // and the heartbeat then finds the lock gone
        await client.del(lock.key(blogID));
        reason = await aborted(folder.signal);

        writeError = await attempt(() =>
          storage.write(blogID, "/late.txt", "late")
        );
        entryError = await attempt(() =>
          Entry.set(blogID, "/late.txt", { path: "/late.txt" })
        );
        assetError = await attempt(() =>
          assets.write(blogID, "_assets/late/a.txt", "late")
        );
        updateError = await attempt(() => folder.update("/late.txt"));
      })
    );

    expect(reason.code).toEqual("ECANCELED");
    expect(reason.reason).toEqual("lost lock");
    expect(writeError).toBe(reason);
    expect(entryError).toBe(reason);
    expect(assetError).toBe(reason);
    expect(updateError).toBe(reason);

    expect(await storage.exists(blogID, "/late.txt")).toBe(false);
    expect(await Entry.get(blogID, "/late.txt")).toBeFalsy();
    expect(await assets.exists(blogID, "_assets/late/a.txt")).toBe(false);

    // The diagnostics are still logged, and nothing is thrown after them
    const end = Date.now() + 10 * 1000;
    while (!logged("[LOCK COMPROMISED]") && Date.now() < end) await sleep(50);
    await sleep(100);
    expect(logged("[LOCK COMPROMISED]")).toBe(true);
    expect(uncaught).toEqual([]);

    // The next sync takes the lock and writes as usual
    await sync(blogID, async function () {
      await storage.write(blogID, "/next.txt", "next");
    });
    expect(await storage.exists(blogID, "/next.txt")).toBe(true);
    expect((await lock.inspect(blogID)).held).toBe(false);
  });

  it("leaves the new holder's lock alone when the old one releases", async function () {
    const blogID = this.blog.id;
    let otherHeld;

    await attempt(() =>
      sync(blogID, async function (folder) {
        await client.del(lock.key(blogID));
        await aborted(folder.signal);
        // Another process takes the lock before this sync ends
        otherHeld = await lock.lock(blogID);
      })
    );

    try {
      const holder = await lock.inspect(blogID);
      expect(holder.held).toBe(true);
      expect(holder.holder).toEqual(otherHeld.token);
    } finally {
      await otherHeld.release();
    }
  });
});
