// New-folder setup in the git store (served/create.js): the folder, read
// through storage/folder alone, becomes the first commit in the store, and a
// user can clone it, push and have Blot sync.
describe("git store: new-folder setup", function () {
  require("clients/git/tests/setup")({ setClientToGit: false, clone: false });

  const fs = require("fs-extra");
  const util = require("util");
  const childProcess = require("child_process");
  const storage = require("storage/folder");
  const folder = require("clients/git/tests/setup/folder");
  const Client = require("clients/git/tests/setup/client");
  const database = require("clients/git/database");
  const context = require("clients/git/served/context");
  const setClientToGit = util.promisify(
    require("clients/git/tests/setup/setClientToGit")
  );
  const { manifest } = require("clients/git/store");
  const { verifyImport } = require("clients/git/store/import");

  async function connect(ctx) {
    ctx.repoUrl = await setClientToGit(ctx.user, ctx.blog, ctx.server.port);
    return Client.forContext(ctx);
  }

  function isEmpty(ctx) {
    return manifest.read(ctx.stores[ctx.blog.id]).then(manifest.isEmpty);
  }

  it("makes the first commit in the store from the folder, without the folder as a work tree", async function () {
    await folder.write(this.blog.id, "/first.txt", "Hello");
    await folder.write(this.blog.id, "/Sub Folder/ünï côdé.txt", "World");
    await folder.write(this.blog.id, "/.gitignore", "drafts/\n*.tmp\n");
    await folder.write(this.blog.id, "/drafts/secret.txt", "Not this");
    await folder.write(this.blog.id, "/scratch.tmp", "Nor this");
    await folder.write(
      this.blog.id,
      "/big.bin",
      Buffer.alloc(3 * 1024 * 1024, 1)
    );

    spyOn(storage, "ensureLocal").and.callThrough();

    const local = await connect(this);

    expect(storage.ensureLocal).not.toHaveBeenCalled();
    expect(await folder.has(this.blog.id, "/.git")).toBe(false);

    const current = await manifest.read(this.stores[this.blog.id]);
    const master = await local.remoteHead();

    expect(current.refs["refs/heads/master"]).toBe(master);
    expect(await database.getApplied(this.blog.id)).toBe(master);

    expect((await local.read("/first.txt")).toString()).toBe("Hello");
    expect((await local.read("/Sub Folder/ünï côdé.txt")).toString()).toBe(
      "World"
    );
    expect((await local.read("/big.bin")).length).toBe(3 * 1024 * 1024);
    expect(await fs.pathExists(local.path("/drafts/secret.txt"))).toBe(false);
    expect(await fs.pathExists(local.path("/scratch.tmp"))).toBe(false);

    // index-pack --strict and fsck --strict on a clone of the store
    await verifyImport({
      store: this.stores[this.blog.id],
      cache: context.cache(),
    });

    // The first push is synced from the store
    await local.writeAndPush("/pushed.txt", "Pushed");
    expect((await folder.read(this.blog.id, "/pushed.txt")).toString()).toBe(
      "Pushed"
    );
  });

  it("makes an initial commit for an empty folder", async function () {
    const local = await connect(this);

    expect(
      (await local.git(["log", "--format=%s", "master"])).stdout.trim()
    ).toBe("Initial commit");

    await local.writeAndPush("/pushed.txt", "Pushed");
    await local.expectSynced();
  });

  it("leaves the store empty when recording the setup fails, so a retry works", async function () {
    await folder.write(this.blog.id, "/first.txt", "Hello");

    const setApplied = database.setApplied;
    let failed = false;

    spyOn(database, "setApplied").and.callFake(async function () {
      if (failed) return setApplied.apply(database, arguments);
      failed = true;
      throw new Error("Redis is down");
    });

    const first = await setClientToGit(
      this.user,
      this.blog,
      this.server.port
    ).then(
      () => null,
      (err) => err
    );

    expect(first).not.toBe(null);
    expect(await isEmpty(this)).toBe(true);

    const local = await connect(this);

    expect((await local.read("/first.txt")).toString()).toBe("Hello");
    expect(
      (await manifest.read(this.stores[this.blog.id])).refs["refs/heads/master"]
    ).toBe(await local.remoteHead());
  });

  it("records the first commit as applied before the store has it, so a setup killed after the swap leaves the first sync its base", async function () {
    await folder.write(this.blog.id, "/first.txt", "Hello");

    const ctx = this;
    const setApplied = database.setApplied;
    let emptyWhenRecorded = null;

    spyOn(database, "setApplied").and.callFake(async function () {
      if (emptyWhenRecorded === null) emptyWhenRecorded = await isEmpty(ctx);
      return setApplied.apply(database, arguments);
    });

    const local = await connect(this);

    expect(emptyWhenRecorded).toBe(true);
    expect(await database.getApplied(this.blog.id)).toBe(
      await local.remoteHead()
    );
  });

  it("stops a setup whose lock a disconnect seized, leaving the store empty", async function () {
    await folder.write(this.blog.id, "/first.txt", "Hello");

    const controller = new AbortController();
    const stub = {
      signal: controller.signal,
      status: function () {},
      log: function () {},
    };

    const err = await require("clients/git/served/create")(this.blog, stub, {
      beforeSave: async function () {
        controller.abort(
          Object.assign(new Error("Sync cancelled: disconnect"), {
            code: "ECANCELED",
          })
        );
      },
    }).then(
      () => null,
      (e) => e
    );

    expect(err && err.code).toBe("ECANCELED");
    expect(await isEmpty(this)).toBe(true);
  });

  it("refuses to set up over a store copy the blog already has, and leaves it alone", async function () {
    await folder.write(this.blog.id, "/first.txt", "Hello");
    await connect(this);

    const store = this.stores[this.blog.id];
    const before = await manifest.read(store);

    const failed = await setClientToGit(
      this.user,
      this.blog,
      this.server.port
    ).then(
      () => null,
      (err) => err
    );

    expect(failed).not.toBe(null);
    expect(failed.code).toBe("EEXIST");
    expect(failed.message).toContain(
      "already has a repository in the git store"
    );

    const after = await manifest.read(store);
    expect(after.seq).toBe(before.seq);
    expect(after.refs).toEqual(before.refs);
  });

  it("leaves the store empty when it fails before the import", async function () {
    await folder.write(this.blog.id, "/first.txt", "Hello");

    const spawn = childProcess.spawn;
    spyOn(childProcess, "spawn").and.callFake(
      function (command, args, options) {
        if (command === "git" && args.indexOf("fast-import") !== -1) {
          return spawn("git", ["this-is-not-a-command"], options);
        }
        return spawn.apply(childProcess, arguments);
      }
    );

    const failed = await setClientToGit(
      this.user,
      this.blog,
      this.server.port
    ).then(
      () => null,
      (err) => err
    );

    expect(failed).not.toBe(null);
    expect(await isEmpty(this)).toBe(true);
  });

  it("never sets up over a repository the blog has, or takes it back", async function () {
    const local = await connect(this);
    const master = await local.remoteHead();

    const again = await require("clients/git/create")(this.blog).then(
      () => null,
      (err) => err
    );

    expect(again && again.code).toBe("EEXIST");
    expect(
      (await manifest.read(this.stores[this.blog.id])).refs["refs/heads/master"]
    ).toBe(master);
  });
});
