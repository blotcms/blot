const database = require("../database");
const client = require("../../../models/client");

describe("onedrive database", function () {
  global.test.blog();

  function account(changes) {
    return Object.assign(
      {
        account_id: "acct-" + Math.random().toString(36).slice(2),
        email: "a@example.com",
        refresh_token: "refresh",
        access_token: "access",
        access_token_expires: Date.now() + 3600 * 1000,
        folder_id: "folder",
        transfer_pending: true,
      },
      changes
    );
  }

  it("returns null without an account", async function () {
    expect(await database.get(this.blog.id)).toBe(null);
  });

  it("round trips typed fields and defaults the rest", async function () {
    const saved = account();
    await database.set(this.blog.id, saved);
    const got = await database.get(this.blog.id);

    expect(got.account_id).toBe(saved.account_id);
    expect(got.transfer_pending).toBe(true);
    expect(got.access_token_expires).toBe(saved.access_token_expires);
    expect(got.error_code).toBe(0);
    expect(got.delta_link).toBe("");
    await database.drop(this.blog.id);
  });

  it("merges changes and clears the error on error_code 0", async function () {
    const blogID = this.blog.id;
    await database.set(blogID, account());
    await database.setError(blogID, {
      persist: true,
      status: 401,
      source: "auth",
    });
    const first = await database.get(blogID);
    expect(first.error_code).toBe(401);
    expect(first.error_since).toBeGreaterThan(0);

    // The same error keeps its original time
    await database.setError(blogID, {
      persist: true,
      status: 401,
      source: "auth",
    });
    expect((await database.get(blogID)).error_since).toBe(first.error_since);

    await database.set(blogID, { error_code: 0, last_sync: 5 });
    const cleared = await database.get(blogID);
    expect(cleared.error_source).toBe("");
    expect(cleared.error_since).toBe(0);
    expect(cleared.last_sync).toBe(5);
    expect(cleared.refresh_token).toBe("refresh");
    await database.drop(blogID);
  });

  it("writes only the fields it is given", async function () {
    const blogID = this.blog.id;
    await database.set(blogID, account());

    // Another writer moves the delta link on after this one read the row
    await client.hSet("blog:" + blogID + ":onedrive:account", {
      delta_link: "newer",
      transfer_pending: "false",
    });
    await database.set(blogID, { access_token: "fresh" });

    const row = await database.get(blogID);
    expect(row.access_token).toBe("fresh");
    expect(row.delta_link).toBe("newer");
    expect(row.transfer_pending).toBe(false);
    await database.drop(blogID);
  });

  it("rejects fields of the wrong type", async function () {
    let error;
    try {
      await database.set(this.blog.id, { error_code: "401" });
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
  });

  it("keeps the account's set of sites and moves the site between accounts", async function () {
    const blogID = this.blog.id;
    const one = account();
    const two = account();

    await database.set(blogID, one);
    expect(
      await client.sIsMember(
        "clients:onedrive:account:" + one.account_id + ":blogs",
        blogID
      )
    ).toBeTruthy();

    await database.set(blogID, { account_id: two.account_id });
    expect(
      await client.sIsMember(
        "clients:onedrive:account:" + one.account_id + ":blogs",
        blogID
      )
    ).toBeFalsy();
    expect(
      await client.sIsMember(
        "clients:onedrive:account:" + two.account_id + ":blogs",
        blogID
      )
    ).toBeTruthy();

    await database.drop(blogID);
    expect(
      await client.sIsMember(
        "clients:onedrive:account:" + two.account_id + ":blogs",
        blogID
      )
    ).toBeFalsy();
  });

  it("lists only sites that use the OneDrive client", async function () {
    const blogID = this.blog.id;
    const saved = account();
    await database.set(blogID, saved);

    expect(await database.listBlogs(saved.account_id)).toEqual([]);

    await require("../../../models/blog").set(blogID, { client: "onedrive" });
    expect(await database.listBlogs(saved.account_id)).toEqual([blogID]);
    await database.drop(blogID);
  });

  it("drop removes the row, the tokens and the item map", async function () {
    const blogID = this.blog.id;
    await database.set(blogID, account());
    await require("../items").save(
      blogID,
      new Map([["a", { n: "a", p: "f" }]])
    );

    await database.drop(blogID);

    expect(await database.get(blogID)).toBe(null);
    expect((await require("../items").load(blogID)).size).toBe(0);
  });

  it("stores the account's subscription and finds it again", async function () {
    const accountID = "sub-" + Math.random().toString(36).slice(2);
    const id = "subscription-" + accountID;

    await database.setSubscription(accountID, {
      id,
      expires: 123,
      blog: "blog_1",
    });

    expect(await database.getSubscription(accountID)).toEqual({
      id,
      expires: 123,
      blog: "blog_1",
    });
    expect(await database.accountForSubscription(id)).toBe(accountID);
    expect(
      (await database.listSubscriptions()).find(
        (s) => s.accountID === accountID
      )
    ).toEqual({ accountID, id, expires: 123, blog: "blog_1" });

    await database.dropSubscription(accountID);
    expect(await database.getSubscription(accountID)).toBe(null);
    expect(await database.accountForSubscription(id)).toBe(null);
    expect(
      (await database.listSubscriptions()).find(
        (s) => s.accountID === accountID
      )
    ).toBeUndefined();
  });
});
