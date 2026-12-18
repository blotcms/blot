const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");

// watchChanges against an in-memory channel store and a fake Drive. The
// webhook (routes/site.js) checks each notification's token against the one
// stored here, so a channel must be opened with a token and stored with it.
describe("google drive watchChanges", function () {
  const SA = "test-sa-watch-changes";
  const HOUR = 60 * 60 * 1000;

  function load() {
    const stored = new Map();
    const channel = {
      store: async (id, data) => stored.set(id, { ...data }),
      get: async (id) => stored.get(id) || null,
      delete: async (id) => stored.delete(id),
      listByServiceAccount: async () => [...stored.keys()],
    };
    const watchChanges = loadWithStubs(require.resolve("../watchChanges"), {
      "../database": { channel },
      "../../../helper/clfdate": () => "[date]",
    });

    const drive = {
      watched: [],
      stopped: [],
      changes: {
        getStartPageToken: async () => ({ data: { startPageToken: "1" } }),
        watch: async ({ requestBody }) => {
          drive.watched.push(requestBody);
          return {
            data: {
              id: requestBody.id,
              resourceId: "resource-" + drive.watched.length,
              expiration: String(requestBody.expiration),
            },
          };
        },
      },
      channels: {
        stop: async ({ requestBody }) => drive.stopped.push(requestBody.id),
      },
    };

    return { watchChanges, drive, stored, channel };
  }

  beforeEach(function () {
    spyOn(console, "log");
    spyOn(console, "error");
  });

  it("opens a channel with a secret token and stores the same token", async function () {
    const { watchChanges, drive, stored } = load();

    await watchChanges(SA, drive);

    expect(drive.watched.length).toBe(1);
    const { id, token } = drive.watched[0];
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(0);
    expect(stored.get(id).token).toBe(token);
  });

  it("keeps a valid channel which has a token", async function () {
    const { watchChanges, drive, channel } = load();
    await channel.store("old", {
      type: "changes.watch",
      serviceAccountId: SA,
      channelId: "old",
      resourceId: "resource-old",
      expiration: String(Date.now() + 10 * HOUR),
      token: "a-token",
    });

    await watchChanges(SA, drive);

    expect(drive.watched).toEqual([]);
  });

  it("replaces a valid channel opened without a token", async function () {
    const { watchChanges, drive, stored, channel } = load();
    await channel.store("old", {
      type: "changes.watch",
      serviceAccountId: SA,
      channelId: "old",
      resourceId: "resource-old",
      expiration: String(Date.now() + 10 * HOUR),
    });

    await watchChanges(SA, drive);

    expect(drive.watched.length).toBe(1);
    expect(drive.stopped).toEqual(["old"]);
    expect([...stored.keys()]).toEqual([drive.watched[0].id]);
    expect(stored.get(drive.watched[0].id).token).toBe(drive.watched[0].token);
  });
});
