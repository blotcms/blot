describe("onedrive subscriptions", function () {
  const require_ = (id) => require.cache[require.resolve(id)];
  const graphPath = require.resolve("clients/onedrive/util/graph");
  const subscriptionsPath = require.resolve("clients/onedrive/subscriptions");

  const DAY = 24 * 60 * 60 * 1000;

  let database;
  let subscriptions;
  let requests;
  let failures;
  let originalGraph;
  let stored;
  let blogs;
  let unavailable;

  beforeEach(function () {
    database = require("clients/onedrive/database");
    requests = [];
    failures = {};
    stored = {};
    blogs = {};

    spyOn(database, "get").and.callFake(async (blogID) => ({
      account_id: "account-1",
      blogID,
    }));
    spyOn(database, "getSubscription").and.callFake(
      async (accountID) => stored[accountID] || null
    );
    spyOn(database, "setSubscription").and.callFake(
      async (accountID, value) => {
        stored[accountID] = Object.assign({ accountID }, value);
      }
    );
    spyOn(database, "dropSubscription").and.callFake(async (accountID) => {
      delete stored[accountID];
    });
    spyOn(database, "listSubscriptions").and.callFake(async () =>
      Object.values(stored)
    );
    spyOn(database, "listBlogs").and.callFake(
      async (accountID) => blogs[accountID] || []
    );
    unavailable = {};
    spyOn(database, "subscriptionUnavailable").and.callFake(
      async (accountID) => !!unavailable[accountID]
    );
    spyOn(database, "setSubscriptionUnavailable").and.callFake(
      async (accountID, ms) => {
        unavailable[accountID] = ms;
      }
    );

    originalGraph = require_("clients/onedrive/util/graph");
    require.cache[graphPath] = {
      id: graphPath,
      filename: graphPath,
      loaded: true,
      exports: async function Graph(blogID) {
        return {
          request: async (method, path, options) => {
            requests.push({
              blogID,
              method,
              path,
              body: options && options.body,
            });
            const failure = failures[method + " " + path];
            if (failure) throw Object.assign(new Error("failed"), failure);
            if (method === "POST") {
              return {
                id: "sub-new",
                expirationDateTime: options.body.expirationDateTime,
              };
            }
            if (method === "PATCH") {
              return { expirationDateTime: options.body.expirationDateTime };
            }
            return null;
          },
        };
      },
    };
    delete require.cache[subscriptionsPath];
    subscriptions = require("clients/onedrive/subscriptions");
  });

  afterEach(function () {
    if (originalGraph) require.cache[graphPath] = originalGraph;
    else delete require.cache[graphPath];
    delete require.cache[subscriptionsPath];
  });

  describe("ensure", function () {
    it("creates a subscription on the app folder when the account has none", async function () {
      await subscriptions.ensure("blog_1");

      expect(requests.length).toBe(1);
      expect(requests[0].method).toBe("POST");
      expect(requests[0].path).toBe("/subscriptions");
      expect(requests[0].body.resource).toBe("/me/drive/special/approot");
      expect(requests[0].body.changeType).toBe("updated");
      expect(requests[0].body.notificationUrl).toMatch(
        /^https:\/\/.+\/clients\/onedrive\/webhook$/
      );
      expect(stored["account-1"].id).toBe("sub-new");
      expect(stored["account-1"].blog).toBe("blog_1");
    });

    it("leaves a live subscription alone and replaces an expired one", async function () {
      stored["account-1"] = {
        id: "sub-old",
        expires: Date.now() + 10 * DAY,
        blog: "blog_1",
      };
      await subscriptions.ensure("blog_1");
      expect(requests).toEqual([]);

      stored["account-1"].expires = Date.now() - DAY;
      await subscriptions.ensure("blog_1");
      expect(requests.length).toBe(1);
      expect(stored["account-1"].id).toBe("sub-new");
    });
  });

  describe("accounts Microsoft refuses", function () {
    const migrated = {
      status: 503,
      code: "ExtensionError",
      graphMessage: "User content migrated. Cannot access disabled item.",
    };

    it("marks the account for a day instead of failing", async function () {
      failures["POST /subscriptions"] = migrated;

      await subscriptions.ensure("blog_1");

      expect(requests.length).toBe(1);
      expect(stored["account-1"]).toBeUndefined();
      expect(unavailable["account-1"]).toBe(subscriptions.UNAVAILABLE_MS);
      expect(await subscriptions.live("account-1")).toBe(false);
    });

    it("doesn't ask again while the account is marked", async function () {
      unavailable["account-1"] = 1;

      await subscriptions.ensure("blog_1");

      expect(requests).toEqual([]);
    });

    it("still throws other errors", async function () {
      failures["POST /subscriptions"] = {
        status: 500,
        code: "generalException",
      };

      let error;
      try {
        await subscriptions.ensure("blog_1");
      } catch (e) {
        error = e;
      }
      expect(error).toBeDefined();
      expect(unavailable["account-1"]).toBeUndefined();
    });

    it("drops a subscription that can no longer be renewed", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-soon",
        expires: Date.now() + DAY,
        blog: "blog_1",
      };
      blogs["account-1"] = ["blog_1"];
      failures["PATCH /subscriptions/sub-soon"] = migrated;
      failures["POST /subscriptions"] = migrated;

      await subscriptions.renewAll();

      expect(stored["account-1"]).toBeUndefined();
      expect(unavailable["account-1"]).toBe(subscriptions.UNAVAILABLE_MS);
    });
  });

  describe("renewAll", function () {
    it("renews only the subscriptions expiring soon", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-soon",
        expires: Date.now() + DAY,
        blog: "blog_1",
      };
      stored["account-2"] = {
        accountID: "account-2",
        id: "sub-later",
        expires: Date.now() + 20 * DAY,
        blog: "blog_2",
      };
      blogs["account-1"] = ["blog_1"];
      blogs["account-2"] = ["blog_2"];

      await subscriptions.renewAll();

      expect(requests.length).toBe(1);
      expect(requests[0].method).toBe("PATCH");
      expect(requests[0].path).toBe("/subscriptions/sub-soon");
      expect(stored["account-1"].expires).toBeGreaterThan(
        Date.now() + 20 * DAY
      );
    });

    it("creates the subscription again when Graph has forgotten it", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-gone",
        expires: Date.now() + DAY,
        blog: "blog_1",
      };
      blogs["account-1"] = ["blog_1"];
      failures["PATCH /subscriptions/sub-gone"] = { status: 404 };

      await subscriptions.renewAll();

      expect(requests.map((r) => r.method)).toEqual(["PATCH", "POST"]);
      expect(stored["account-1"].id).toBe("sub-new");
    });

    it("moves renewal to another site when the renewing one has gone", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-1",
        expires: Date.now() + DAY,
        blog: "blog_gone",
      };
      blogs["account-1"] = ["blog_2"];

      await subscriptions.renewAll();

      expect(requests[0].blogID).toBe("blog_2");
      expect(stored["account-1"].blog).toBe("blog_2");
    });

    it("keeps going when one account fails", async function () {
      spyOn(console, "error");
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-1",
        expires: Date.now() + DAY,
        blog: "blog_1",
      };
      stored["account-2"] = {
        accountID: "account-2",
        id: "sub-2",
        expires: Date.now() + DAY,
        blog: "blog_2",
      };
      blogs["account-1"] = ["blog_1"];
      blogs["account-2"] = ["blog_2"];
      failures["PATCH /subscriptions/sub-1"] = { status: 500 };

      await subscriptions.renewAll();

      expect(requests.map((r) => r.path)).toEqual([
        "/subscriptions/sub-1",
        "/subscriptions/sub-2",
      ]);
    });
  });

  describe("release", function () {
    it("deletes the subscription when no site is left on the account", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-1",
        expires: Date.now() + 10 * DAY,
        blog: "blog_1",
      };
      blogs["account-1"] = [];

      await subscriptions.release("blog_1", "account-1");

      expect(requests.map((r) => r.method + " " + r.path)).toEqual([
        "DELETE /subscriptions/sub-1",
      ]);
      expect(stored["account-1"]).toBeUndefined();
    });

    it("hands renewal to another site when one is left", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-1",
        expires: Date.now() + 10 * DAY,
        blog: "blog_1",
      };
      blogs["account-1"] = ["blog_2"];

      await subscriptions.release("blog_1", "account-1");

      expect(requests).toEqual([]);
      expect(stored["account-1"].id).toBe("sub-1");
      expect(stored["account-1"].blog).toBe("blog_2");
    });

    it("ignores the leaving site when it is still listed on the account", async function () {
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-1",
        expires: Date.now() + 10 * DAY,
        blog: "blog_1",
      };
      blogs["account-1"] = ["blog_1"];

      await subscriptions.release("blog_1", "account-1");

      expect(requests.map((r) => r.method + " " + r.path)).toEqual([
        "DELETE /subscriptions/sub-1",
      ]);
      expect(stored["account-1"]).toBeUndefined();
    });

    it("still drops the record when Graph refuses the delete", async function () {
      spyOn(console, "log");
      stored["account-1"] = {
        accountID: "account-1",
        id: "sub-1",
        expires: Date.now() + 10 * DAY,
        blog: "blog_1",
      };
      failures["DELETE /subscriptions/sub-1"] = { status: 401 };

      await subscriptions.release("blog_1", "account-1");

      expect(stored["account-1"]).toBeUndefined();
    });
  });
});
