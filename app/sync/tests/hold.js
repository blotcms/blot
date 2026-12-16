describe("sync/hold", function () {
  const hold = require("../hold");
  const sync = require("../index");
  const lock = require("../lock");
  const readOnly = require("../../helper/readOnly");

  global.test.timeout(60 * 1000);

  global.test.blog();

  beforeEach(async function () {
    await readOnly.disable();
  });

  // A failing test must not leave the freeze on for other specs
  afterEach(async function () {
    await readOnly.disable();
  });

  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function trySync(blogID) {
    try {
      await sync(blogID, async function () {});
    } catch (err) {
      return err;
    }

    return null;
  }

  it("runs fn holding the lock, so a sync cannot take it, and releases it after", async function () {
    const blogID = this.blog.id;
    let syncError;

    const result = await hold(blogID, async function () {
      expect((await lock.inspect(blogID)).held).toBe(true);
      syncError = await trySync(blogID);
      return "done";
    });

    expect(result).toEqual("done");
    expect(syncError && syncError.message).toEqual(
      "Failed to acquire folder lock"
    );
    expect((await lock.inspect(blogID)).held).toBe(false);

    // And a sync can take it again afterwards
    expect(await trySync(blogID)).toBe(null);
  });

  it("releases the lock when fn throws", async function () {
    const blogID = this.blog.id;
    let err;

    try {
      await hold(blogID, async function () {
        throw new Error("boom");
      });
    } catch (e) {
      err = e;
    }

    expect(err && err.message).toEqual("boom");
    expect((await lock.inspect(blogID)).held).toBe(false);
  });

  it("rejects with ELOCKED when the lock is held, without running fn", async function () {
    const blogID = this.blog.id;
    const held = await lock.lock(blogID);
    let called = false;
    let err;

    try {
      await hold(blogID, async function () {
        called = true;
      });
    } catch (e) {
      err = e;
    } finally {
      await held.release();
    }

    expect(called).toBe(false);
    expect(err && err.code).toEqual("ELOCKED");
  });

  it("waits while the data directory is read-only", async function () {
    const blogID = this.blog.id;
    let called = false;

    await readOnly.enable({ reason: "test", ttl: 100 });

    const finished = hold(blogID, async function () {
      called = true;
    });

    // Longer than the poll interval, so it has checked at least once more
    await wait(2500);

    expect(called).toBe(false);
    expect((await lock.inspect(blogID)).held).toBe(false);

    await readOnly.disable();
    await finished;

    expect(called).toBe(true);
    expect((await lock.inspect(blogID)).held).toBe(false);
  });

  it("holds the lock of a disabled blog", async function () {
    const blogID = this.blog.id;

    await this.blog.update({ isDisabled: true });

    expect(
      await hold(blogID, async function () {
        return (await lock.inspect(blogID)).held;
      })
    ).toBe(true);

    await this.blog.update({ isDisabled: false });
  });
});
