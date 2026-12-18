const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");

// Loads routes/site.js with its dependencies stubbed and returns the handler
// for POST /webhook/changes.watch/:serviceAccountId. Follow-ups for blogs
// already syncing are covered in clients/util/tests/followUpSync.js; here
// run stands in for followUps.run.
function load({
  blogIDs,
  disabled = [],
  sync = jasmine.createSpy("sync"),
  run,
  lookupError,
  channels = { "channel-1": OPEN_CHANNEL },
}) {
  let handler;
  let syncBlog;
  const route = {
    post: function (fn) {
      handler = fn;
      return route;
    },
  };
  const router = { route: () => route };
  // The real follow-up queue module, over a stubbed followUpSync, and the real
  // syncOrThrow, over the stubbed sync
  const followUps = loadWithStubs(require.resolve("../sync/followUps"), {
    "./syncOrThrow": loadWithStubs(require.resolve("../sync/syncOrThrow"), {
      ".": sync,
    }),
    "../../util/followUpSync": function (followUpName, fn) {
      syncBlog = fn;
      return { run };
    },
  });

  loadWithStubs(require.resolve("../routes/site"), {
    "../../../helper/clfdate": () => "[date]",
    express: {
      Router: function () {
        return router;
      },
    },
    "../sync/followUps": followUps,
    "../util/isDisabled": async (blogID) => disabled.includes(blogID),
    "../database": {
      channel: {
        get: async (channelId) => channels[channelId] || null,
      },
      blog: {
        iterateByServiceAccountId: async function (id, fn) {
          if (lookupError) throw lookupError;
          for (const blogID of blogIDs) await fn(blogID, {});
        },
      },
    },
  });

  function deliver(headers = OPEN_HEADERS, serviceAccountId = "account") {
    const res = { sendStatus: jasmine.createSpy("sendStatus") };
    const next = jasmine.createSpy("next");
    handler({ params: { serviceAccountId }, headers }, res, next);
    return { res, next };
  }

  deliver.syncBlog = (blogID) => syncBlog(blogID);
  return deliver;
}

// A channel serviceAccount/watchChanges.js opened, and the headers Drive sends
// with its notifications
const OPEN_CHANNEL = {
  type: "changes.watch",
  serviceAccountId: "account",
  channelId: "channel-1",
  resourceId: "resource-1",
  expiration: String(Date.now() + 60 * 60 * 1000),
  token: "secret-token",
};
const OPEN_HEADERS = {
  "x-goog-channel-id": "channel-1",
  "x-goog-resource-id": "resource-1",
  "x-goog-channel-token": "secret-token",
  "x-goog-resource-state": "change",
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("google drive changes.watch webhook", function () {
  it("replies 200 before any sync has finished", async function () {
    const run = jasmine.createSpy("run").and.returnValue(new Promise(() => {}));
    const deliver = load({ blogIDs: ["blog_a"], run });

    const { res } = deliver();
    await flush();

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(run).toHaveBeenCalledWith("blog_a");
  });

  it("passes a blog lookup failure to next instead of replying 200", async function () {
    const run = jasmine.createSpy("run");
    const lookupError = new Error("redis down");
    const deliver = load({ blogIDs: ["blog_a"], run, lookupError });

    const { res, next } = deliver();
    await flush();

    expect(next).toHaveBeenCalledWith(lookupError);
    expect(res.sendStatus).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("skips a disabled blog without syncing it", async function () {
    const run = jasmine.createSpy("run");
    const deliver = load({
      blogIDs: ["blog_a", "blog_b"],
      disabled: ["blog_a"],
      run,
    });

    const { res } = deliver();
    await flush();

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(run.calls.allArgs()).toEqual([["blog_b"]]);
  });

  it("keeps blogs isolated when one fails", async function () {
    const run = jasmine.createSpy("run").and.callFake(async (blogID) => {
      if (blogID === "blog_a") throw new Error("boom");
    });
    const deliver = load({ blogIDs: ["blog_a", "blog_b"], run });

    deliver();
    await flush();
    expect(run.calls.allArgs()).toEqual([["blog_a"], ["blog_b"]]);
  });

  it("asks sync to reject when the folder is locked, so a follow-up is queued", async function () {
    const sync = jasmine.createSpy("sync").and.returnValue(Promise.resolve({}));
    const deliver = load({ blogIDs: [], sync, run: jasmine.createSpy("run") });

    await deliver.syncBlog("blog_a");

    expect(sync).toHaveBeenCalledWith("blog_a", { rethrowLocked: true });
  });

  it("rejects when the sync resolves false, so the follow-up retries it", async function () {
    const sync = jasmine
      .createSpy("sync")
      .and.returnValue(Promise.resolve(false));
    const deliver = load({ blogIDs: [], sync, run: jasmine.createSpy("run") });

    let error;
    try {
      await deliver.syncBlog("blog_a");
    } catch (err) {
      error = err;
    }

    expect(error && error.message).toBe("Google Drive sync did not complete");
  });

  describe("checks the notification came from a channel it opened", function () {
    beforeEach(function () {
      spyOn(console, "log");
    });

    // Replies 200, syncs nothing, and logs why, without the token
    async function expectIgnored(reason, deliver, run, ...args) {
      console.log.calls.reset();
      const { res, next } = deliver(...args);
      await flush();
      expect(res.sendStatus).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      const logged = console.log.calls.allArgs().flat().join("\n");
      expect(logged).toContain("Ignored changes.watch webhook");
      expect(logged).toContain(reason);
      expect(logged).not.toContain("secret-token");
      expect(logged).not.toContain("wrong-token");
    }

    it("syncs for a stored channel with its resource ID and token", async function () {
      const run = jasmine.createSpy("run");
      const deliver = load({ blogIDs: ["blog_a"], run });

      const { res } = deliver();
      await flush();

      expect(res.sendStatus).toHaveBeenCalledWith(200);
      expect(run).toHaveBeenCalledWith("blog_a");
    });

    it("syncs nothing for a POST without channel headers", async function () {
      const run = jasmine.createSpy("run");
      await expectIgnored(
        "missing channel headers",
        load({ blogIDs: ["blog_a"], run }),
        run,
        {}
      );
    });

    it("syncs nothing for a channel it never opened", async function () {
      const run = jasmine.createSpy("run");
      await expectIgnored(
        "unknown channel",
        load({ blogIDs: ["blog_a"], run }),
        run,
        {
          ...OPEN_HEADERS,
          "x-goog-channel-id": "made-up",
        }
      );
    });

    it("syncs nothing when the resource ID differs", async function () {
      const run = jasmine.createSpy("run");
      await expectIgnored(
        "resource ID does not match",
        load({ blogIDs: ["blog_a"], run }),
        run,
        {
          ...OPEN_HEADERS,
          "x-goog-resource-id": "resource-2",
        }
      );
    });

    it("syncs nothing with a wrong or missing token", async function () {
      const run = jasmine.createSpy("run");
      const deliver = load({ blogIDs: ["blog_a"], run });
      await expectIgnored("missing or wrong token", deliver, run, {
        ...OPEN_HEADERS,
        "x-goog-channel-token": "wrong-token!",
      });
      const { "x-goog-channel-token": _token, ...withoutToken } = OPEN_HEADERS;
      await expectIgnored("missing or wrong token", deliver, run, withoutToken);
    });

    it("syncs nothing for another service account's channel", async function () {
      const run = jasmine.createSpy("run");
      await expectIgnored(
        "belongs to another service account",
        load({ blogIDs: ["blog_a"], run }),
        run,
        OPEN_HEADERS,
        "other-account"
      );
    });

    it("syncs nothing for a channel of another type", async function () {
      const run = jasmine.createSpy("run");
      const channels = {
        "channel-1": { ...OPEN_CHANNEL, type: "files.watch" },
      };
      await expectIgnored(
        "is a files.watch channel",
        load({ blogIDs: ["blog_a"], run, channels }),
        run
      );
    });

    it("trusts a channel opened before tokens on its IDs alone", async function () {
      const run = jasmine.createSpy("run");
      const { token: _token, ...legacy } = OPEN_CHANNEL;
      const deliver = load({
        blogIDs: ["blog_a"],
        run,
        channels: { "channel-1": legacy },
      });
      const { "x-goog-channel-token": _header, ...withoutToken } = OPEN_HEADERS;

      deliver(withoutToken);
      await flush();

      expect(run).toHaveBeenCalledWith("blog_a");
    });

    it("passes a channel lookup failure to next", async function () {
      const run = jasmine.createSpy("run");
      const failure = new Error("redis down");
      const channels = {};
      Object.defineProperty(channels, "channel-1", {
        get() {
          throw failure;
        },
      });
      const { res, next } = load({ blogIDs: ["blog_a"], run, channels })();
      await flush();

      expect(next).toHaveBeenCalledWith(failure);
      expect(res.sendStatus).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });
  });
});
