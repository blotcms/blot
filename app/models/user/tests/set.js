describe("user", function () {
  global.test.user();

  const set = require("../index").set;
  const client = require("models/client");
  const key = require("../key");

  it("set will remove key for old email when email changes", async function () {
    const test = this;

    const uid = await client.get(key.email(test.user.email));
    expect(uid).toEqual(test.user.uid);

    await set(uid, { email: "foo@gmail.com" });

    const updatedUid = await client.get(key.email(test.user.email));
    expect(updatedUid).toEqual(null);
  });
});
