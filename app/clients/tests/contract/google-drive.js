// The sync client contract (./index.js) run against the Google Drive
// client, through its adapter and fake remote (./google-drive/). Every
// behaviour runs twice: with changes reaching the client through the
// changes.list reader alone, so the reader itself is checked, and through
// the reader and the changes.watch webhook together, as in production. The
// webhook's sync walks the whole folder, so on its own it would bring in
// whatever the reader missed.
const PATHS = {
  changes: "through changes.list",
  both: "through changes.list and the webhook",
};

for (const [via, label] of Object.entries(PATHS)) {
  describe("sync client contract: Google Drive " + label, function () {
    const { behaviours } = require("./index");
    const createAdapter = require("./google-drive/adapter");

    global.test.timeout(60 * 1000);
    global.test.blog();

    beforeEach(function () {
      this.adapter = createAdapter({ via });
    });

    // Declared after global.test.blog(), so it runs before the blog is
    // removed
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
}
