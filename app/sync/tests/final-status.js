describe("sync's final status", function () {
  const sync = require("../index");
  const Blog = require("../../models/blog");

  global.test.blog();

  async function newest(blogID) {
    const statuses = (await Blog.getStatuses(blogID)).statuses;
    return statuses.length ? statuses[0].message : undefined;
  }

  // The messenger doesn't wait for its status to be stored, so wait for the
  // newest message to be the one expected, then a little longer, so that a
  // message written after it would have landed too
  async function latest(blogID, expected) {
    for (let i = 0; i < 20 && (await newest(blogID)) !== expected; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    return newest(blogID);
  }

  it("says Synced after a sync that succeeds", async function () {
    await sync(this.blog.id, async function (folder) {
      folder.status("Downloading /a.txt");
    });

    expect(await latest(this.blog.id, "Synced")).toBe("Synced");
  });

  it("keeps an error the sync wrote", async function () {
    await sync(this.blog.id, async function (folder) {
      folder.status("Error: the folder was removed");
    });

    expect(await latest(this.blog.id, "Error: the folder was removed")).toBe(
      "Error: the folder was removed"
    );
  });

  it("says Synced when a later message replaced the error", async function () {
    await sync(this.blog.id, async function (folder) {
      folder.status("Error: one file failed");
      folder.status("Downloading /b.txt");
    });

    expect(await latest(this.blog.id, "Synced")).toBe("Synced");
  });

  it("says the sync failed when it threw without writing an error", async function () {
    const thrown = new Error("boom");

    await expectAsync(
      sync(this.blog.id, async function (folder) {
        folder.status("Downloading /c.txt");
        throw thrown;
      })
    ).toBeRejectedWith(thrown);

    expect(await latest(this.blog.id, "Error syncing folder")).toBe(
      "Error syncing folder"
    );
  });

  it("ends on the error it wrote when it failed after more messages", async function () {
    const thrown = new Error("boom");

    await expectAsync(
      sync(this.blog.id, async function (folder) {
        folder.status("Error: the folder was removed");
        folder.status("Downloading /d.txt");
        throw thrown;
      })
    ).toBeRejectedWith(thrown);

    expect(await latest(this.blog.id, "Error: the folder was removed")).toBe(
      "Error: the folder was removed"
    );
  });
});
