// The sync client contract (./index.js) run against the iCloud client,
// through its adapter and fake macserver (./icloud/)
describe("sync client contract: iCloud", function () {
  const { behaviours } = require("./index");
  const createAdapter = require("./icloud/adapter");

  global.test.timeout(60 * 1000);
  global.test.blog();

  beforeEach(function () {
    this.adapter = createAdapter();
  });

  // Declared after global.test.blog(), so it runs before the blog is removed
  afterEach(async function () {
    await this.adapter.cleanup();
  });

  // The in-process server the fake macserver and the client's routes share
  afterAll(async function () {
    await createAdapter.close();
  });

  for (const behaviour of behaviours) {
    it(behaviour.title, async function () {
      // A behaviour the client can't express, or fails because of a known
      // bug: the adapter says which, and why
      const reason = this.adapter.pending[behaviour.id];
      if (reason) pending(reason);
      if (!behaviour.connects) await this.adapter.connect(this.blog);
      await behaviour.run({
        adapter: this.adapter,
        remote: this.adapter.remote,
        blog: this.blog,
      });
    });
  }

  // The two paths of a case-only rename reach Blot in either order (see
  // ./icloud/fake.js). The loop above sends the new path first; this sends
  // the old path's /delete first.
  it("a folder renamed remotely in case only keeps its entries, old path first", async function () {
    const behaviour = behaviours.find(({ id }) => id === "case-rename");
    this.adapter = createAdapter({ newPathFirst: false });
    await this.adapter.connect(this.blog);
    await behaviour.run({
      adapter: this.adapter,
      remote: this.adapter.remote,
      blog: this.blog,
    });
  });
});
