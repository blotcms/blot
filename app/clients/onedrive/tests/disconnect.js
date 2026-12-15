describe("onedrive disconnect", function () {
  const names = {
    disconnect: "clients/onedrive/disconnect",
    database: "clients/onedrive/database",
    subscriptions: "clients/onedrive/subscriptions",
    seize: "sync/seize",
    placeholders: "clients/util/placeholders",
    blog: "models/blog",
  };
  const paths = {};
  Object.keys(names).forEach((k) => (paths[k] = require.resolve(names[k])));
  const originals = {};
  let events;

  beforeEach(function () {
    Object.values(paths).forEach((p) => (originals[p] = require.cache[p]));
    events = [];
  });

  afterEach(function () {
    Object.values(paths).forEach((p) => {
      if (originals[p]) require.cache[p] = originals[p];
      else delete require.cache[p];
    });
  });

  function load(stubs = {}) {
    require.cache[paths.seize] = {
      exports: async (_id, fn) => fn({ signal: new AbortController().signal }),
    };
    require.cache[paths.database] = {
      exports: {
        get: async () => ({ account_id: "acc" }),
        drop: async () => events.push("drop"),
      },
    };
    require.cache[paths.blog] = {
      exports: { set: async (_id, c) => events.push("client=" + c.client) },
    };
    require.cache[paths.subscriptions] = {
      exports: {
        release: async (id, acc) => {
          events.push("release " + acc);
          if (stubs.releaseFails) throw new Error("boom");
        },
      },
    };
    require.cache[paths.placeholders] = {
      exports: { removeAtDisconnect: async () => events.push("placeholders") },
    };
    delete require.cache[paths.disconnect];
    return require(names.disconnect);
  }

  it("drops the account, releases the subscription, then removes placeholders", async function () {
    await load()("blog_1");
    expect(events).toEqual(["client=", "drop", "release acc", "placeholders"]);
  });

  it("still disconnects when releasing the subscription fails", async function () {
    await load({ releaseFails: true })("blog_1");
    expect(events).toContain("drop");
    expect(events).toContain("placeholders");
  });
});
