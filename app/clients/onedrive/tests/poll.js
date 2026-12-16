describe("onedrive poll", function () {
  const require_ = (id) => require.cache[require.resolve(id)];
  const graphPath = require.resolve("clients/onedrive/util/graph");
  const pollPath = require.resolve("clients/onedrive/poll");

  const MINUTE = 60 * 1000;

  describe("adjust", function () {
    let poll;

    beforeAll(function () {
      poll = require("clients/onedrive/poll");
    });

    const state = (changes) =>
      Object.assign(
        {
          interval: poll.START_MS,
          changedAt: 0,
          throttledAt: 0,
          throttledInterval: 0,
        },
        changes
      );

    it("speeds up a step after a quiet stretch, down to the minimum", function () {
      const now = Date.now();
      const quiet = state({ changedAt: now - poll.SPEED_UP_AFTER_MS });
      const next = poll.adjust(quiet, { throttled: false }, now);
      expect(next.interval).toBe(poll.START_MS - poll.STEP_MS);
      expect(next.changedAt).toBe(now);

      const fastest = state({
        interval: poll.MIN_MS,
        changedAt: now - poll.SPEED_UP_AFTER_MS,
      });
      expect(poll.adjust(fastest, { throttled: false }, now)).toBe(fastest);
    });

    it("waits between steps", function () {
      const now = Date.now();
      const recent = state({ changedAt: now - MINUTE });
      expect(poll.adjust(recent, { throttled: false }, now)).toBe(recent);
    });

    it("doubles on a throttle, up to the maximum", function () {
      const now = Date.now();
      const next = poll.adjust(
        state({ interval: 8000 }),
        { throttled: true },
        now
      );
      expect(next.interval).toBe(16000);
      expect(next.throttledAt).toBe(now);
      expect(next.throttledInterval).toBe(8000);

      const slowest = state({ interval: poll.MAX_MS });
      expect(poll.adjust(slowest, { throttled: true }, now).interval).toBe(
        poll.MAX_MS
      );
    });

    it("stays above a throttled gap for a day", function () {
      const now = Date.now();
      const after = state({
        interval: 9000,
        changedAt: now - poll.SPEED_UP_AFTER_MS,
        throttledAt: now - MINUTE,
        throttledInterval: 8000,
      });
      expect(poll.adjust(after, { throttled: false }, now)).toBe(after);

      const dayLater = Object.assign({}, after, {
        throttledAt: now - poll.REMEMBER_THROTTLE_MS,
      });
      expect(poll.adjust(dayLater, { throttled: false }, now).interval).toBe(
        8000
      );
    });
  });

  describe("appThrottled", function () {
    const { appThrottled } = require("clients/onedrive/poll");

    it("slows every poll only when throttling looks app-wide", function () {
      const result = (polled, ...accounts) => ({
        polled,
        throttled: new Set(accounts),
      });
      expect(appThrottled(result(10))).toBe(false);
      expect(appThrottled(result(10, "a"))).toBe(false);
      expect(appThrottled(result(10, "a", "b"))).toBe(true);
      expect(appThrottled(result(1, "a"))).toBe(true);
    });
  });

  describe("round", function () {
    let database, Blog, subscriptions, throttle;
    let accounts, blogs, live, pages, synced, originalGraph, poller, requests;

    beforeEach(function () {
      database = require("clients/onedrive/database");
      Blog = require("models/blog");
      subscriptions = require("clients/onedrive/subscriptions");
      throttle = require("clients/onedrive/util/throttle");

      accounts = {};
      blogs = {};
      live = {};
      pages = {};
      synced = [];
      requests = [];

      spyOn(database, "listAllBlogs").and.callFake(async () =>
        Object.keys(accounts)
      );
      spyOn(database, "get").and.callFake(
        async (blogID) => accounts[blogID] || null
      );
      spyOn(database, "removeBlog").and.callFake(async (blogID) => {
        delete accounts[blogID];
      });
      spyOn(Blog, "get").and.callFake(async ({ id }) => blogs[id] || null);
      spyOn(subscriptions, "live").and.callFake(
        async (accountID) => !!live[accountID]
      );
      spyOn(throttle, "pausedFor").and.callFake(async () => 0);

      originalGraph = require_("clients/onedrive/util/graph");
      require.cache[graphPath] = {
        id: graphPath,
        filename: graphPath,
        loaded: true,
        exports: async function Graph(blogID) {
          return {
            request: async (method, path, options) => {
              requests.push({ blogID, path, options });
              const page = pages[blogID];
              if (page instanceof Error) throw page;
              return page;
            },
          };
        },
      };
      delete require.cache[pollPath];
      const { Poller } = require("clients/onedrive/poll");
      poller = Poller({
        sync: async (blogID) => {
          synced.push(blogID);
        },
      });
    });

    afterEach(function () {
      if (originalGraph) require.cache[graphPath] = originalGraph;
      else delete require.cache[graphPath];
      delete require.cache[pollPath];
    });

    function site(blogID, changes) {
      accounts[blogID] = Object.assign(
        {
          account_id: "account-" + blogID,
          folder_id: "folder",
          delta_link: "https://graph.microsoft.com/delta?token=" + blogID,
          transfer_pending: false,
          error_code: 0,
          error_source: "",
        },
        changes
      );
      blogs[blogID] = { id: blogID, client: "onedrive", isDisabled: false };
      pages[blogID] = { value: [], "@odata.deltaLink": "next" };
    }

    const signal = () => new AbortController().signal;
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it("syncs only the sites whose delta lists changes", async function () {
      site("blog_quiet");
      site("blog_changed");
      pages.blog_changed = {
        value: [{ id: "x", name: "post.md" }],
        "@odata.deltaLink": "next",
      };

      const result = await poller.round(signal());
      await settle();

      expect(result.polled).toBe(2);
      expect(result.changed).toBe(1);
      expect(synced).toEqual(["blog_changed"]);
      expect(requests[0].options.retry).toBe(false);
      expect(requests.map((r) => r.path).sort()).toEqual([
        accounts.blog_changed.delta_link,
        accounts.blog_quiet.delta_link,
      ]);
    });

    it("skips sites with a live subscription, a pause or an issue", async function () {
      site("blog_subscribed");
      live["account-blog_subscribed"] = true;
      site("blog_paused");
      throttle.pausedFor.and.callFake(async (accountID) =>
        accountID === "account-blog_paused" ? 1000 : 0
      );
      site("blog_signed_out", { error_code: 401, error_source: "auth" });
      site("blog_transfer", { transfer_pending: true });
      site("blog_disabled");
      blogs.blog_disabled.isDisabled = true;

      const result = await poller.round(signal());

      expect(result.polled).toBe(0);
      expect(requests).toEqual([]);
    });

    it("forgets sites that left OneDrive", async function () {
      site("blog_moved");
      blogs.blog_moved.client = "dropbox";

      await poller.round(signal());

      expect(database.removeBlog).toHaveBeenCalledWith("blog_moved");
      expect(requests).toEqual([]);
    });

    it("reports a throttle and its Retry-After", async function () {
      site("blog_throttled");
      pages.blog_throttled = Object.assign(new Error("Graph GET 429"), {
        status: 429,
        retryAfter: 42,
      });

      const result = await poller.round(signal());

      expect(Array.from(result.throttled)).toEqual(["account-blog_throttled"]);
      expect(result.pause).toBe(42 * 1000);
      expect(synced).toEqual([]);
    });

    it("syncs a site whose delta link expired", async function () {
      site("blog_expired");
      pages.blog_expired = Object.assign(new Error("Graph GET 410"), {
        status: 410,
      });

      const result = await poller.round(signal());
      await settle();

      expect(result.throttled.size).toBe(0);
      expect(synced).toEqual(["blog_expired"]);
    });

    it("doesn't report a change again while its sync runs", async function () {
      let finish;
      poller = require("clients/onedrive/poll").Poller({
        sync: (blogID) =>
          new Promise((resolve) => {
            synced.push(blogID);
            finish = resolve;
          }),
      });
      site("blog_busy");
      pages.blog_busy = { value: [{ id: "x" }], "@odata.deltaLink": "next" };

      await poller.round(signal());
      await poller.round(signal());
      expect(synced).toEqual(["blog_busy"]);

      finish();
      await settle();
      await poller.round(signal());
      expect(synced).toEqual(["blog_busy", "blog_busy"]);
    });
    it("holds back a site whose sync leaves its changes behind", async function () {
      site("blog_failing");
      pages.blog_failing = { value: [{ id: "x" }], "@odata.deltaLink": "next" };

      await poller.round(signal());
      await settle();
      expect(synced.length).toBe(1);

      // The sync failed: the delta link didn't move, so the same changes
      // come back and the next sync waits
      await poller.round(signal());
      await settle();
      expect(synced.length).toBe(2);
      await poller.round(signal());
      await settle();
      expect(synced.length).toBe(2);

      // A sync that moved the link on resets it
      accounts.blog_failing.delta_link = "https://graph.microsoft.com/delta?2";
      await poller.round(signal());
      await settle();
      expect(synced.length).toBe(3);
    });
  });
});
