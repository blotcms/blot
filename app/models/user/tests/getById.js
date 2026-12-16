const client = require("models/client");
const key = require("../key");
const getById = require("../getById");

describe("user getById", function () {
  const uid = "user_getbyid_test";
  const validUser = {
    uid: uid,
    email: "getbyid@example.com",
    blogs: [],
    isDisabled: false,
    lastSession: "",
    passwordHash: "hash123",
    subscription: {},
    paypal: {},
  };

  beforeEach(async function () {
    await client.sAdd(key.uids, uid);
  });

  afterEach(async function () {
    await client.del(key.user(uid));
    await client.sRem(key.uids, uid);
  });

  it("returns null for non-existent user", async function () {
    const result = await getById("user_nonexistent");
    expect(result).toBeNull();
  });

  it("retrieves a user by uid", async function () {
    await client.set(key.user(uid), JSON.stringify(validUser));
    const result = await getById(uid);
    expect(result.uid).toEqual(uid);
    expect(result.email).toEqual("getbyid@example.com");
  });

  it("preserves existing created and welcomeEmailSent values", async function () {
    const userWithValues = Object.assign({}, validUser, {
      created: 1234567890,
      welcomeEmailSent: false,
    });
    await client.set(key.user(uid), JSON.stringify(userWithValues));
    const result = await getById(uid);
    expect(result.created).toBe(1234567890);
    expect(result.welcomeEmailSent).toBe(false);
  });

  it("returns error for invalid JSON", async function () {
    await client.set(key.user(uid), "not valid json");
    const error = await getById(uid).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("BADJSON");
  });

  it("returns error for JSON that is not an object", async function () {
    await client.set(key.user(uid), JSON.stringify("string value"));
    const error = await getById(uid).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
  });
});
