describe("user reads without a callback", function () {
  const client = require("models/client");
  const key = require("../key");
  const getById = require("../getById");
  const getByEmail = require("../getByEmail");
  const getAllIds = require("../getAllIds");
  const hashPassword = require("../hashPassword");
  const checkPassword = require("../checkPassword");
  const generateAccessToken = require("../generateAccessToken");
  const checkAccessToken = require("../checkAccessToken");

  const uid = "user_promise_forms_test";
  const email = "promise-forms@example.com";

  async function expectRejection(promise, message) {
    let error;
    try {
      await promise;
    } catch (err) {
      error = err;
    }
    expect(error && error.message).toBe(message);
  }

  afterEach(async function () {
    await client.del(key.user(uid));
    await client.del(key.email(email));
    await client.sRem(key.uids, uid);
  });

  it("returns promises for lookups", async function () {
    const passwordHash = await hashPassword("correct horse");
    await client.sAdd(key.uids, uid);
    await client.set(key.email(email), uid);
    await client.set(
      key.user(uid),
      JSON.stringify({ uid, email, passwordHash, blogs: [] })
    );

    expect((await getById(uid)).email).toBe(email);
    expect((await getByEmail(" " + email.toUpperCase() + " ")).uid).toBe(uid);
    expect(await getById("user_nonexistent_promise")).toBe(null);
    expect(await getAllIds()).toContain(uid);
    expect(await checkPassword(uid, "correct horse")).toBe(true);
    expect(await checkPassword(uid, "wrong")).toBe(false);
    await expectRejection(
      checkPassword("user_nonexistent_promise", "x"),
      "No user"
    );
  });

  it("returns promises for access tokens, which can be used once", async function () {
    const token = await generateAccessToken({ uid: uid });
    expect(await checkAccessToken(token)).toBe(uid);
    await expectRejection(checkAccessToken(token), "Invalid access token");
  });
});
