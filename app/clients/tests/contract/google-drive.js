// The sync client contract (./index.js) run against the Google Drive
// client, through its adapter and fake remote (./google-drive/)
describe("sync client contract: Google Drive", function () {
  const { behaviours } = require("./index");
  const createAdapter = require("./google-drive/adapter");

  global.test.timeout(60 * 1000);
  global.test.blog();

  beforeEach(function () {
    this.adapter = createAdapter();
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
      if (!behaviour.connects) await this.adapter.connect(this.blog);
      await behaviour.run({
        adapter: this.adapter,
        remote: this.adapter.remote,
        blog: this.blog,
      });
    });
  }
});
