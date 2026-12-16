const client = require("models/client");
const key = require("../key");
const getAllIds = require("../getAllIds");

describe("user getAllIds", function () {
  const testUids = ["user_getall_001", "user_getall_002", "user_getall_003"];

  beforeEach(async function () {
    for (let i = 0; i < testUids.length; i++) {
      await client.sAdd(key.uids, testUids[i]);
    }
  });

  afterEach(async function () {
    for (let i = 0; i < testUids.length; i++) {
      await client.sRem(key.uids, testUids[i]);
    }
  });

  it("returns an array", async function () {
    const ids = await getAllIds();
    expect(Array.isArray(ids)).toBe(true);
  });

  it("returns all user IDs from the set", async function () {
    const ids = await getAllIds();
    for (let i = 0; i < testUids.length; i++) {
      expect(ids).toContain(testUids[i]);
    }
  });

  it("returns empty array when no users exist", async function () {
    for (let i = 0; i < testUids.length; i++) {
      await client.sRem(key.uids, testUids[i]);
    }
    const ids = await getAllIds();
    expect(ids).toEqual([]);
  });

  it("handles adding and removing users", async function () {
    const newUid = "user_getall_new";
    await client.sAdd(key.uids, newUid);

    let ids = await getAllIds();
    expect(ids).toContain(newUid);

    await client.sRem(key.uids, newUid);

    ids = await getAllIds();
    expect(ids).not.toContain(newUid);
  });
});
