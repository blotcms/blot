// The first clone and the first push are recorded for the dashboard's setup
// steps (database.getProgress), and disconnecting forgets them
describe("git client setup progress", function () {
  require("./setup")({ clone: false, client: true });

  const database = require("clients/git/database");
  const disconnect = require("clients/git/disconnect");

  // Clones are recorded without holding up the fetch
  async function eventually(check) {
    for (let i = 0; i < 50; i++) {
      if (await check()) return true;
      await new Promise(function (resolve) {
        setTimeout(resolve, 20);
      });
    }
    return false;
  }

  it("records the clone, then the push", async function () {
    const blogID = this.blog.id;

    expect(
      await eventually(async function () {
        return (await database.getProgress(blogID)).cloned;
      })
    ).toBe(true);
    expect((await database.getProgress(blogID)).pushed).toBe(false);

    await this.local.writeAndPush("/first.txt", "First");

    expect(await database.getProgress(blogID)).toEqual({
      cloned: true,
      pushed: true,
    });
  });

  it("doesn't count a clone the store refused", async function () {
    const blogID = this.blog.id;
    const local = this.local;

    // The clone made by the set-up may still be recording itself
    await eventually(async function () {
      return (await database.getProgress(blogID)).cloned;
    });
    await database.clearProgress(blogID);

    // The store serves no shallow clones: it answers with an ERR line
    await expectAsync(
      local.cloneAgain({ args: ["--depth", "1"] })
    ).toBeRejected();
    await new Promise(function (resolve) {
      setTimeout(resolve, 300);
    });
    expect((await database.getProgress(blogID)).cloned).toBe(false);

    await local.cloneAgain();
    expect(
      await eventually(async function () {
        return (await database.getProgress(blogID)).cloned;
      })
    ).toBe(true);
  });

  it("counts a push as a clone", async function () {
    await database.clearProgress(this.blog.id);
    await database.markPushed(this.blog.id);

    expect(await database.getProgress(this.blog.id)).toEqual({
      cloned: true,
      pushed: true,
    });
  });

  it("forgets both on disconnect", async function () {
    await this.local.writeAndPush("/first.txt", "First");
    await disconnect(this.blog.id);

    expect(await database.getProgress(this.blog.id)).toEqual({
      cloned: false,
      pushed: false,
    });
  });
});
