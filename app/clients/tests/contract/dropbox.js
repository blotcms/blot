// The sync client contract (./index.js) run against the Dropbox client,
// through its adapter and fake remote (./dropbox/)
describe("sync client contract: Dropbox", function () {
  const { behaviours } = require("./index");
  const createAdapter = require("./dropbox/adapter");

  // The failure behaviour waits out the download's own retries (about 6s)
  global.test.timeout(60 * 1000);
  global.test.blog();

  beforeEach(async function () {
    this.adapter = createAdapter();
    await this.adapter.connect(this.blog);
  });

  // Declared after global.test.blog(), so it runs before the blog is removed
  afterEach(async function () {
    await this.adapter.cleanup();
  });

  for (const behaviour of behaviours) {
    it(behaviour.title, async function () {
      // A behaviour the client can't express, or fails because of a known
      // bug: the adapter says which, and why
      const reason = this.adapter.pending[behaviour.id];
      if (reason) pending(reason);
      await behaviour.run({
        adapter: this.adapter,
        remote: this.adapter.remote,
        blog: this.blog,
      });
    });
  }
});
