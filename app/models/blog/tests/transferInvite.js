describe("Blog.transferInvite", function () {
  var transferInvite = require("../transferInvite");
  var blogID = "blog_transferinvitespec";

  afterEach(async function () {
    await transferInvite.cancel(blogID);
  });

  it("finds an offer by its token and by its site", async function () {
    var token = await transferInvite.create(blogID, "uid_a", "b@example.com");
    var offer = await transferInvite.get(token);

    expect(offer).toEqual(
      jasmine.objectContaining({
        token: token,
        blogID: blogID,
        from: "uid_a",
        email: "b@example.com",
      })
    );
    expect((await transferInvite.pending(blogID)).token).toBe(token);
  });

  it("replaces an earlier offer for the same site", async function () {
    var first = await transferInvite.create(blogID, "uid_a", "b@example.com");
    var second = await transferInvite.create(blogID, "uid_a", "c@example.com");

    expect(await transferInvite.get(first)).toBeNull();
    expect((await transferInvite.get(second)).email).toBe("c@example.com");
  });

  it("can be cancelled", async function () {
    var token = await transferInvite.create(blogID, "uid_a", "b@example.com");

    await transferInvite.cancel(blogID);

    expect(await transferInvite.get(token)).toBeNull();
    expect(await transferInvite.pending(blogID)).toBeNull();
  });

  it("is claimed once", async function () {
    var token = await transferInvite.create(blogID, "uid_a", "b@example.com");
    var offer = await transferInvite.get(token);

    var results = await Promise.all([
      transferInvite.claim(offer),
      transferInvite.claim(offer),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(await transferInvite.get(token)).toBeNull();
    expect(await transferInvite.pending(blogID)).toBeNull();
  });

  it("ignores tokens that aren't its own shape", async function () {
    expect(await transferInvite.get("../../etc")).toBeNull();
    expect(await transferInvite.get(undefined)).toBeNull();
  });
});
