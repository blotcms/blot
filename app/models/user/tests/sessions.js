var client = require("models/client");
var key = require("../key");
var User = require("../index");

describe("user sessions", function () {
  var uid = "user_sessions_test";
  var sessionIDs = ["current", "other", "another"];

  function sessionKey(sessionID) {
    return "sess:" + sessionID;
  }

  beforeEach(async function () {
    for (const sessionID of sessionIDs) {
      await client.set(sessionKey(sessionID), JSON.stringify({ uid: uid }));
      await User.addSession(uid, sessionID);
    }
  });

  afterEach(async function () {
    await client.del(sessionIDs.map(sessionKey).concat(key.sessions(uid)));
  });

  it("keeps the index at least as long as a session", async function () {
    var ttl = await client.ttl(key.sessions(uid));
    var { MAX_AGE_MS } = require("dashboard/util/session");
    expect(ttl).not.toBeLessThan(MAX_AGE_MS / 1000);
  });

  it("signs out every other session and keeps the current one", async function () {
    expect(await User.endSessions(uid, { except: "current" })).toBe(2);

    expect(await client.exists(sessionKey("current"))).toBe(1);
    expect(await client.exists(sessionKey("other"))).toBe(0);
    expect(await client.exists(sessionKey("another"))).toBe(0);
    expect(await client.sMembers(key.sessions(uid))).toEqual(["current"]);
  });

  it("serves no cached copy of a session it signed out", async function () {
    // Read through the shared client, which caches sess: keys
    expect(await client.get(sessionKey("other"))).not.toBeNull();

    await User.endSessions(uid, { except: "current" });

    expect(await client.get(sessionKey("other"))).toBeNull();
  });

  it("drops IDs whose session already expired", async function () {
    await client.del(sessionKey("another"));

    await User.endSessions(uid, { except: "current" });

    expect(await client.sMembers(key.sessions(uid))).toEqual(["current"]);
  });

  it("signs out every session without an exception", async function () {
    await User.endSessions(uid);

    expect(await client.exists(sessionIDs.map(sessionKey))).toBe(0);
    expect(await client.exists(key.sessions(uid))).toBe(0);
  });

  it("forgets a session which signed out", async function () {
    await User.removeSession(uid, "other");

    expect((await client.sMembers(key.sessions(uid))).sort()).toEqual([
      "another",
      "current",
    ]);
  });
});
