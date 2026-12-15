describe("onedrive setup", function () {
  const paths = {
    setup: require.resolve("clients/onedrive/routes/setup"),
    sync: require.resolve("sync"),
    database: require.resolve("clients/onedrive/database"),
    oauth: require.resolve("clients/onedrive/util/oauth"),
    reset: require.resolve("clients/onedrive/sync/reset-from-blot"),
    subscriptions: require.resolve("clients/onedrive/subscriptions"),
    fetch: require.resolve("node-fetch"),
  };

  const originals = {};
  let controller, events;

  beforeEach(function () {
    Object.values(paths).forEach((p) => (originals[p] = require.cache[p]));
    controller = new AbortController();
    events = [];
  });

  afterEach(function () {
    Object.values(paths).forEach((p) => {
      if (originals[p]) require.cache[p] = originals[p];
      else delete require.cache[p];
    });
  });

  function load(stubs = {}) {
    require.cache[paths.sync] = {
      exports: async (_id, fn) =>
        fn({
          signal: controller.signal,
          status: (m) => events.push("status: " + m),
          update: async () => {},
        }),
    };
    require.cache[paths.oauth] = {
      exports: {
        exchangeCode: async () => {
          events.push("exchange");
          return { access_token: "a", refresh_token: "r", expires_in: 3600 };
        },
        getProfile: async () => {
          events.push("get /me");
          return { account_id: "acc", email: "a@example.com", name: "A" };
        },
      },
    };
    require.cache[paths.fetch] = {
      exports: async (url, options) => {
        const post = options.method === "POST";
        events.push(post ? "create folder" : "get " + url.split("/v1.0")[1]);
        const body = url.endsWith("/me")
          ? { id: "acc", mail: "a@example.com", displayName: "A" }
          : post
            ? { id: "f1", name: "Site", webUrl: "https://od/f1" }
            : { id: "root" };
        return { ok: true, status: 200, json: async () => body };
      },
    };
    require.cache[paths.database] = {
      exports: {
        get: async () => null,
        set: async (_id, changes) => {
          events.push("database " + JSON.stringify(changes.transfer_pending));
          if (stubs.afterSet) stubs.afterSet();
        },
      },
    };
    require.cache[paths.reset] = {
      exports: async () => events.push("transfer"),
    };
    require.cache[paths.subscriptions] = {
      exports: {
        ensure: async () => {
          events.push("ensure");
          if (stubs.ensureFails) throw new Error("no subscription");
        },
      },
    };
    delete require.cache[paths.setup];
    return require("clients/onedrive/routes/setup");
  }

  const account = () => ({
    code: "c",
    redirectUri: "u",
    blog: { id: "blog_1", title: "Site" },
  });

  it("writes the account with transfer_pending before the transfer", async function () {
    const setup = load();
    const session = { onedrive: {}, save: jasmine.createSpy("save") };
    await setup(account(), session);

    const order = events.filter((e) => !e.startsWith("status"));
    expect(order).toEqual([
      "exchange",
      "get /me",
      "get /me/drive/special/approot",
      "create folder",
      "database true",
      "transfer",
      "ensure",
    ]);
    expect(session.onedrive).toBeUndefined();
  });

  it("does not fail when the subscription can't be made", async function () {
    const setup = load({ ensureFails: true });
    const session = { onedrive: {}, save: () => {} };
    await setup(account(), session);
    expect(events).toContain("transfer");
  });

  it("stops without transferring when aborted after the account is written", async function () {
    const setup = load({ afterSet: () => controller.abort() });
    const session = { onedrive: {}, save: () => {} };
    let error;
    try {
      await setup(account(), session);
    } catch (err) {
      error = err;
    }
    expect(error.message).toBe("OneDrive setup aborted");
    expect(events).not.toContain("transfer");
    expect(events).not.toContain("ensure");
    expect(session.onedrive).toBeUndefined();
  });
});
