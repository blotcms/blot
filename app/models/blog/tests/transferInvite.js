describe("Blog.transferInvite", function () {
  const transferInvite = require("../transferInvite");
  const blogID = "blog_transferinvitespec";

  afterEach(async function () {
    await transferInvite.cancel(blogID);
  });

  it("finds an offer by its token and by its site", async function () {
    const token = await transferInvite.create(blogID, "uid_a", "b@example.com");
    const offer = await transferInvite.get(token);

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
    const first = await transferInvite.create(blogID, "uid_a", "b@example.com");
    const second = await transferInvite.create(
      blogID,
      "uid_a",
      "c@example.com"
    );

    expect(await transferInvite.get(first)).toBeNull();
    expect((await transferInvite.get(second)).email).toBe("c@example.com");
  });

  it("can be cancelled", async function () {
    const token = await transferInvite.create(blogID, "uid_a", "b@example.com");

    await transferInvite.cancel(blogID);

    expect(await transferInvite.get(token)).toBeNull();
    expect(await transferInvite.pending(blogID)).toBeNull();
  });

  it("is claimed once", async function () {
    const token = await transferInvite.create(blogID, "uid_a", "b@example.com");
    const offer = await transferInvite.get(token);

    const results = await Promise.all([
      transferInvite.claim(offer),
      transferInvite.claim(offer),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(await transferInvite.get(token)).toBeNull();
    expect(await transferInvite.pending(blogID)).toBeNull();
  });

  it("is held by one account while it pays", async function () {
    const token = await transferInvite.create(blogID, "uid_a", "b@example.com");
    const offer = await transferInvite.get(token);

    expect(await transferInvite.beingAccepted(blogID)).toBe(false);
    expect(await transferInvite.reserve(offer, "uid_b")).toBe(true);
    // The bank's return to the same account
    expect(await transferInvite.reserve(offer, "uid_b")).toBe(true);
    expect(await transferInvite.reserve(offer, "uid_c")).toBe(false);
    expect(await transferInvite.beingAccepted(blogID)).toBe(true);

    expect(await transferInvite.claim(offer)).toBe(true);
    expect(await transferInvite.beingAccepted(blogID)).toBe(false);
  });

  it("can't be claimed once its site's pointer is gone", async function () {
    const client = require("models/client");
    const token = await transferInvite.create(blogID, "uid_a", "b@example.com");
    const offer = await transferInvite.get(token);

    // As Blog.remove deletes blog:<id>:*
    await client.del("blog:" + blogID + ":transfer");

    expect(await transferInvite.claim(offer)).toBe(false);
    await client.del("transfer:" + token);
  });

  it("ignores tokens that aren't its own shape", async function () {
    expect(await transferInvite.get("../../etc")).toBeNull();
    expect(await transferInvite.get(undefined)).toBeNull();
  });
});
