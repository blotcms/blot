describe("Blog.transfer", function () {
  const Blog = require("..");
  const User = require("../../user");
  const client = require("../../client");
  const database = require("../../../clients/git/database");
  const removalBilling = require("../removalBilling");
  const resume = require("../../../scheduler/resume-blog-removal");

  global.test.user();

  beforeEach(async function () {
    this.blog = await Blog.create(this.user.uid, {
      handle: "transferblog" + Date.now(),
    });
    const hash = await User.hashPassword("recipient-password");
    this.recipient = await User.create(
      "transfer-recipient-" + Date.now() + "@example.com",
      hash,
      {},
      {}
    );
  });

  afterEach(async function () {
    await removalBilling.clear(this.blog.id);
    await Blog.remove(this.blog.id).catch(() => {});
    await User.remove(this.recipient.uid).catch(() => {});
  });

  it("gives the site to the new owner and takes it off the former owner's list", async function () {
    const result = await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(result).toEqual({ from: this.user.uid, to: this.recipient.uid });
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(
      this.recipient.uid
    );

    const former = await User.getById(this.user.uid);
    const recipient = await User.getById(this.recipient.uid);

    expect(former.blogs).not.toContain(this.blog.id);
    expect(former.lastSession).toBe("");
    expect(recipient.blogs).toEqual([this.blog.id]);
    expect(await removalBilling.pending()).toEqual([]);
  });

  it("changes nothing when run again", async function () {
    await Blog.transfer(this.blog.id, this.recipient.uid);
    const result = await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(result).toEqual({
      from: this.recipient.uid,
      to: this.recipient.uid,
    });
    expect((await User.getById(this.recipient.uid)).blogs).toEqual([
      this.blog.id,
    ]);
  });

  it("finishes a transfer that was cut off after the owner changed", async function () {
    // The state a kill leaves after the owner changed
    await removalBilling.record(this.blog.id, this.user.uid);
    await client.hSet(Blog.key.info(this.blog.id), "owner", this.recipient.uid);

    const result = await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(result).toEqual({ from: this.user.uid, to: this.recipient.uid });
    expect((await User.getById(this.recipient.uid)).blogs).toEqual([
      this.blog.id,
    ]);
    expect((await User.getById(this.user.uid)).blogs).not.toContain(
      this.blog.id
    );
    expect(await removalBilling.pending()).toEqual([]);
  });

  it("lets the scheduler finish a transfer that was cut off", async function () {
    spyOn(console, "log");
    await removalBilling.record(this.blog.id, this.user.uid, 0);
    await client.hSet(Blog.key.info(this.blog.id), "owner", this.recipient.uid);

    await resume();

    expect((await User.getById(this.user.uid)).blogs).not.toContain(
      this.blog.id
    );
    expect((await User.getById(this.recipient.uid)).blogs).toEqual([
      this.blog.id,
    ]);
    expect(await removalBilling.pending()).toEqual([]);
    expect(await Blog.get({ id: this.blog.id })).toBeDefined();
  });

  it("lets the scheduler drop the record of a transfer cut off before the owner changed", async function () {
    spyOn(console, "log");
    await removalBilling.record(this.blog.id, this.user.uid, 0);

    await resume();

    expect(await removalBilling.pending()).toEqual([]);
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
  });

  it("moves Git access with a Git site", async function () {
    await Blog.set(this.blog.id, { client: "git" });
    await database.createToken(this.user.uid);

    await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(await database.getToken(this.recipient.uid)).toEqual(
      jasmine.any(String)
    );
    expect(await database.getToken(this.user.uid)).toBeNull();

    await database.flush(this.recipient.uid);
  });

  it("keeps the former owner's Git token while they have another Git site", async function () {
    const other = await Blog.create(this.user.uid, {
      handle: "transferother" + Date.now(),
    });

    try {
      await Blog.set(this.blog.id, { client: "git" });
      await Blog.set(other.id, { client: "git" });
      await database.createToken(this.user.uid);
      const token = await database.getToken(this.user.uid);

      await Blog.transfer(this.blog.id, this.recipient.uid);

      expect(await database.getToken(this.user.uid)).toBe(token);
      expect(await database.getToken(this.recipient.uid)).not.toBe(token);
    } finally {
      await Blog.set(other.id, { client: "" });
      await Blog.remove(other.id);
      await database.flush(this.recipient.uid);
    }
  });

  it("refuses a user who doesn't exist", async function () {
    let error;

    try {
      await Blog.transfer(this.blog.id, "nobody");
    } catch (err) {
      error = err;
    }

    expect(error && error.message).toMatch(/No user/);
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
  });
});

// What a transfer does to the accounts' bills, the folder connection and the
// site's addresses, with Stripe and the folder clients stubbed
describe("Blog.transfer's effects", function () {
  const Blog = require("..");
  const User = require("../../user");
  const client = require("../../client");
  const removalBilling = require("../removalBilling");
  const loadWithStubs = require("../../../../scripts/tests/util/loadWithStubs");

  global.test.user();

  beforeEach(async function () {
    const stamp = Date.now();

    this.blog = await Blog.create(this.user.uid, {
      handle: "effects" + stamp,
    });
    this.other = await Blog.create(this.user.uid, {
      handle: "effectsother" + stamp,
    });
    this.recipient = await User.create(
      "effects-recipient-" + stamp + "@example.com",
      await User.hashPassword("recipient-password"),
      {},
      {}
    );

    this.clients = {};
    for (const name of ["dropbox", "google-drive", "icloud", "onedrive", "git"])
      this.clients[name] = {
        disconnect: jasmine.createSpy(name + ".disconnect"),
      };

    this.stripe = { update: jasmine.createSpy("subscriptions.update") };
    this.stripe.update.and.callFake(async (id, params) => ({
      id,
      customer: "cus_1",
      status: "active",
      quantity: params.quantity,
      current_period_start: Math.floor(Date.now() / 1000),
    }));

    const decreaseSubscription = loadWithStubs(
      require.resolve("../../../helper/decreaseSubscription"),
      {
        "./stripe": {
          client: () => ({ subscriptions: { update: this.stripe.update } }),
          itemChange: (subscription, change) => change,
          STORED_EXPAND: [],
        },
        "./email": { SUBSCRIPTION_DECREASE() {} },
      }
    );

    this.decrease = jasmine
      .createSpy("decreaseSubscription")
      .and.callFake(decreaseSubscription);

    this.transfer = loadWithStubs(require.resolve("../transfer"), {
      "../../clients": this.clients,
      "../../helper/decreaseSubscription": this.decrease,
    });
  });

  afterEach(async function () {
    await removalBilling.clear(this.blog.id);
    await Blog.remove(this.blog.id).catch(() => {});
    await Blog.remove(this.other.id).catch(() => {});
    await User.remove(this.recipient.uid).catch(() => {});
  });

  function subscribe(uid, quantity) {
    return User.set(uid, {
      subscription: {
        id: "sub_" + uid,
        customer: "cus_" + uid,
        status: "active",
        quantity: quantity,
        current_period_start: Math.floor(Date.now() / 1000),
      },
    });
  }

  describe("the bills", function () {
    it("reduces the former owner's subscription to the sites they have left", async function () {
      await subscribe(this.user.uid, 2);

      await this.transfer(this.blog.id, this.recipient.uid);

      expect(this.decrease).toHaveBeenCalledTimes(1);
      expect(this.decrease).toHaveBeenCalledWith(this.user.uid);
      expect(this.stripe.update).toHaveBeenCalledTimes(1);
      expect(this.stripe.update.calls.argsFor(0)[0]).toBe(
        "sub_" + this.user.uid
      );
      expect(this.stripe.update.calls.argsFor(0)[1].quantity).toBe(1);
      expect((await User.getById(this.user.uid)).subscription.quantity).toBe(1);
      expect(await removalBilling.pending()).toEqual([]);
    });

    it("works out the quantity once the site is off the former owner's list", async function () {
      let listed;

      this.decrease.and.callFake(async (uid) => {
        listed = (await User.getById(uid)).blogs.slice();
      });

      await this.transfer(this.blog.id, this.recipient.uid);

      expect(listed).toEqual([this.other.id]);
    });

    it("leaves the new owner's subscription to the caller", async function () {
      await subscribe(this.recipient.uid, 1);

      await this.transfer(this.blog.id, this.recipient.uid);

      expect(this.stripe.update).not.toHaveBeenCalled();
      expect(
        (await User.getById(this.recipient.uid)).subscription.quantity
      ).toBe(1);
    });

    it("keeps the former owner's subscription when it already matches their sites", async function () {
      await subscribe(this.user.uid, 1);

      await this.transfer(this.blog.id, this.recipient.uid);

      expect(this.stripe.update).not.toHaveBeenCalled();
    });

    it("finishes the move and keeps a record for the scheduler when Stripe fails", async function () {
      spyOn(console, "error");
      this.decrease.and.callFake(async () => {
        throw new Error("Stripe is down");
      });

      const result = await this.transfer(this.blog.id, this.recipient.uid);

      expect(result).toEqual({ from: this.user.uid, to: this.recipient.uid });
      expect((await Blog.get({ id: this.blog.id })).owner).toBe(
        this.recipient.uid
      );
      expect(await removalBilling.pending()).toEqual([
        jasmine.objectContaining({
          blogID: this.blog.id,
          uid: this.user.uid,
        }),
      ]);
    });
  });

  describe("the folder connection", function () {
    for (const name of ["dropbox", "google-drive", "icloud", "onedrive"]) {
      it("disconnects " + name + " before the site moves", async function () {
        let ownerAtDisconnect;

        await client.hSet(Blog.key.info(this.blog.id), "client", name);
        this.clients[name].disconnect.and.callFake(async (blogID) => {
          ownerAtDisconnect = (await Blog.get({ id: blogID })).owner;
        });

        await this.transfer(this.blog.id, this.recipient.uid);

        expect(this.clients[name].disconnect).toHaveBeenCalledWith(
          this.blog.id
        );
        expect(ownerAtDisconnect).toBe(this.user.uid);
        expect((await Blog.get({ id: this.blog.id })).owner).toBe(
          this.recipient.uid
        );
      });
    }

    it("doesn't move the site when the folder can't be disconnected", async function () {
      await client.hSet(Blog.key.info(this.blog.id), "client", "dropbox");
      this.clients.dropbox.disconnect.and.callFake(async () => {
        throw new Error("Dropbox said no");
      });

      const error = await this.transfer(this.blog.id, this.recipient.uid).catch(
        (err) => err
      );

      expect(error.message).toBe("Dropbox said no");
      expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
      expect((await User.getById(this.user.uid)).blogs).toContain(this.blog.id);
      expect((await User.getById(this.recipient.uid)).blogs).toEqual([]);
      expect(await removalBilling.pending()).toEqual([]);
      expect(this.decrease).not.toHaveBeenCalled();
    });

    it("disconnects nothing for a site without a cloud folder", async function () {
      await this.transfer(this.blog.id, this.recipient.uid);

      for (const name of Object.keys(this.clients))
        expect(this.clients[name].disconnect).not.toHaveBeenCalled();
    });
  });

  describe("the site's addresses", function () {
    it("still reach the site, with its handle and domain unchanged", async function () {
      const config = require("../../../config");
      const domain = "effects-" + Date.now() + ".test";
      const hosts = [
        "domain:" + domain,
        "domain:www." + domain,
        "domain:" + this.blog.handle + "." + config.host,
        "handle:" + this.blog.handle,
      ];

      await Blog.set(this.blog.id, { domain });

      try {
        await this.transfer(this.blog.id, this.recipient.uid);

        for (const host of hosts)
          expect(await client.get(host)).toBe(this.blog.id);

        const blog = await Blog.get({ domain });

        expect(blog.id).toBe(this.blog.id);
        expect(blog.handle).toBe(this.blog.handle);
        expect(blog.owner).toBe(this.recipient.uid);
      } finally {
        await client.del(["domain:" + domain, "domain:www." + domain]);
      }
    });

    it("stay with the site for the new owner to change, and not for the former one", async function () {
      const config = require("../../../config");
      const domain = "effects-" + Date.now() + ".test";

      await Blog.set(this.blog.id, { domain });
      await this.transfer(this.blog.id, this.recipient.uid);

      try {
        await Blog.set(this.blog.id, { domain: "" });

        expect(await client.get("domain:" + domain)).toBeNull();
        expect(
          await client.get("domain:" + this.blog.handle + "." + config.host)
        ).toBe(this.blog.id);
      } finally {
        await client.del(["domain:" + domain, "domain:www." + domain]);
      }
    });
  });

  describe("a site that isn't there", function () {
    it("can't be transferred", async function () {
      const error = await this.transfer(
        "blog_nosuchsite",
        this.recipient.uid
      ).catch((err) => err);

      expect(error.message).toMatch(/No blog/);
      expect((await User.getById(this.recipient.uid)).blogs).toEqual([]);
    });

    it("is not listed for the new owner by a transfer run after the site was deleted", async function () {
      await removalBilling.record(this.blog.id, this.user.uid);
      await client.hSet(
        Blog.key.info(this.blog.id),
        "owner",
        this.recipient.uid
      );
      await Blog.remove(this.blog.id);

      const error = await this.transfer(this.blog.id, this.recipient.uid).catch(
        (err) => err
      );

      expect(error.message).toMatch(/No blog/);
      expect((await User.getById(this.recipient.uid)).blogs).toEqual([]);
    });

    it("does nothing when given to the account that already has it", async function () {
      const result = await this.transfer(this.blog.id, this.user.uid);

      expect(result).toEqual({ from: this.user.uid, to: this.user.uid });
      expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
      expect((await User.getById(this.user.uid)).blogs).toContain(this.blog.id);
      expect(this.decrease).not.toHaveBeenCalled();
    });
  });
});
