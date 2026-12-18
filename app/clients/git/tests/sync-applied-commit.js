// IMPLEMENTATION-SPECIFIC. The commit that Blot last applied to a blog's
// entries is recorded in Redis, and the next sync diffs from it (#2259). It is
// not something a user can see, but it is what makes a sync that was
// interrupted catch up, so it is pinned here with a real git client.
// sync-redis-unavailable.js covers the same with git and Redis faked.
describe("git client: the last applied commit", function () {
  require("./setup")({ clone: false, client: true });

  const database = require("../database");
  const Entry = require("../../../models/entry");
  const disconnect = require("../disconnect");
  const sync = require("../sync");
  const write = require("../write");
  const helpers = require("./setup/helpers");
  const folder = require("./setup/folder");

  const getApplied = database.getApplied;
  const setApplied = database.setApplied;
  const removeApplied = database.removeApplied;

  const NOT_A_COMMIT = "0123456789012345678901234567890123456789";

  it("is the commit of the last push once it has synced", async function () {
    await this.local.writeAndPush("/first.txt", "First");

    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());

    await this.local.writeAndPush("/second.txt", "Second");

    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("applies a push again if the sync did not get to record it", async function () {
    const before = await this.local.remoteHead();

    await this.local.writeAndPush("/interrupted.txt", "Interrupted");

    // As if the sync stopped after moving the blog folder to the new commit,
    // and before the entry was saved
    await setApplied(this.blog.id, before);
    await Entry.drop(this.blog.id, "/interrupted.txt");
    expect(
      (await helpers.entry(this.blog.id, "/interrupted.txt")).deleted
    ).toBe(true);

    await sync(this.blog.id, this.blog.handle);

    expect(
      (await helpers.entry(this.blog.id, "/interrupted.txt")).deleted
    ).toBe(false);
    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("is set by the next sync if there is none", async function () {
    await this.local.writeAndPush("/before.txt", "Before");
    await removeApplied(this.blog.id);

    await this.local.writeAndPush("/after.txt", "After");

    expect((await helpers.entry(this.blog.id, "/after.txt")).deleted).toBe(
      false
    );
    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("once lost, leads to master being compared with the folder", async function () {
    await this.local.commitFiles({
      "/.gitignore": "*.log\n",
      "/kept.txt": "Kept",
      "/gone.txt": "Gone",
      "/Drafts/draft.txt": "Draft",
    });
    await this.local.push();
    // Never in the repository: git ignores it, as setup did
    await folder.write(this.blog.id, "/debug.log", "Debug");
    // Never committed, though git would track it: the folder has its only copy
    await folder.write(this.blog.id, "/uncommitted.txt", "Only here");
    expect((await helpers.entry(this.blog.id, "/gone.txt")).deleted).toBe(
      false
    );

    await removeApplied(this.blog.id);
    await this.local.pull();
    await this.local.remove("/gone.txt");
    await this.local.write("/kept.txt", "Changed");
    await this.local.commit("Remove and change");
    await this.local.push();

    expect(await folder.has(this.blog.id, "/gone.txt")).toBe(false);
    expect((await helpers.entry(this.blog.id, "/gone.txt")).deleted).toBe(true);
    expect(await helpers.blogFile(this, "/kept.txt")).toEqual(
      Buffer.from("Changed")
    );
    expect(await helpers.blogFile(this, "/debug.log")).toEqual(
      Buffer.from("Debug")
    );
    expect(await helpers.blogFile(this, "/uncommitted.txt")).toEqual(
      Buffer.from("Only here")
    );
    expect(await folder.has(this.blog.id, "/Drafts/draft.txt")).toBe(true);
    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("is replaced if it is a commit the repository does not have", async function () {
    await setApplied(this.blog.id, NOT_A_COMMIT);

    await this.local.writeAndPush("/after.txt", "After");

    expect((await helpers.entry(this.blog.id, "/after.txt")).deleted).toBe(
      false
    );
    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("moves to Blot's own commit when it was the commit before", async function () {
    await this.local.writeAndPush("/pushed.txt", "Pushed");
    await write(this.blog.id, "/by-blot.txt", "By Blot");

    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("stays where it is when Blot commits on top of something else", async function () {
    await this.local.writeAndPush("/pushed.txt", "Pushed");
    await setApplied(this.blog.id, NOT_A_COMMIT);
    await write(this.blog.id, "/by-blot.txt", "By Blot");

    expect(await getApplied(this.blog.id)).toBe(NOT_A_COMMIT);

    // and the next sync catches up
    await this.local.pull();
    await this.local.writeAndPush("/later.txt", "Later");

    expect(await getApplied(this.blog.id)).toBe(await this.local.remoteHead());
  });

  it("is forgotten when the blog is disconnected", async function () {
    await this.local.writeAndPush("/pushed.txt", "Pushed");
    expect(await getApplied(this.blog.id)).toEqual(jasmine.any(String));

    await disconnect(this.blog.id);

    expect(await getApplied(this.blog.id)).toBe(null);
  });
});
