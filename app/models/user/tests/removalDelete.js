describe("removal confirmRemoval and deleteAccount", function () {
  const removal = require("../removal");
  const providerCheck = require("../providerCheck");
  const subscriptionLifecycle = require("../subscriptionLifecycle");
  const key = require("../key");
  const User = require("..");
  const Blog = require("../../blog");
  const client = require("../../client");
  const config = require("../../../config");
  const Delete = require("../../../dashboard/account/delete");
  const Email = require("../../../helper/email");

  const DAY = 24 * 60 * 60 * 1000;
  const MONTH = subscriptionLifecycle.ONE_MONTH_MS;

  function seconds(ms) {
    return Math.floor(ms / 1000);
  }

  // A Stripe client whose subscriptions.list pages through `subscriptions`
  function stripeWith(subscriptions) {
    return {
      subscriptions: {
        list: jasmine.createSpy("subscriptions.list").and.callFake(() => ({
          autoPagingEach: async (fn) => subscriptions.forEach(fn),
        })),
      },
      customers: {
        del: jasmine
          .createSpy("customers.del")
          .and.returnValue(Promise.resolve({ deleted: true })),
      },
      invoices: { list: jasmine.createSpy("invoices.list") },
      refunds: { create: jasmine.createSpy("refunds.create") },
    };
  }

  beforeEach(async function () {
    this.originalFetch = global.fetch;
    this.paypal = Object.assign({}, config.paypal);
    config.paypal.client_id = "client";
    config.paypal.secret = "secret";
    config.paypal.api_base = "https://api.sandbox.paypal.com";

    // Cancelled on Stripe a month and a bit ago, not created recently enough
    // for a refund to be due if one were ever tried
    const subscription = {
      id: "sub_gone",
      customer: "cus_" + Date.now(),
      status: "canceled",
      created: seconds(Date.now() - 10 * DAY),
      current_period_end: seconds(Date.now() - MONTH - 2 * DAY),
    };

    this.user = await User.create(
      "removal-" + Date.now() + "@example.com",
      "hash",
      subscription,
      {}
    );
    this.blog = await Blog.create(this.user.uid, {
      handle: "removal" + Date.now(),
    });
    this.user = await User.getById(this.user.uid);
    await User.disable(this.user);

    // Warned more than a week ago of this closure, whose deletion was due
    // a month after its paid period ended, on the date the warning gave
    this.deletesAt = subscription.current_period_end * 1000 + MONTH;
    await client.set(
      key.deletionWarning(this.user.uid),
      JSON.stringify({
        sentAt: Date.now() - 8 * DAY,
        deletesAt: this.deletesAt,
        deleteAfter: Date.now() - DAY,
      })
    );

    this.stripe = stripeWith([
      {
        id: "sub_gone",
        status: "canceled",
        ended_at: subscription.current_period_end,
        current_period_end: subscription.current_period_end,
      },
    ]);
    providerCheck._setStripe(this.stripe);
    Delete._setStripeClient(this.stripe);

    global.fetch = jasmine.createSpy("fetch");
    spyOn(Email, "DELETED");
    spyOn(Email, "DELETED_FIRST_PERIOD");
    spyOn(Email, "ACCOUNT_REMOVED").and.returnValue(Promise.resolve());
    spyOn(console, "log");
    spyOn(console, "warn");
  });

  afterEach(async function () {
    global.fetch = this.originalFetch;
    Object.assign(config.paypal, this.paypal);
    providerCheck._setStripe(null);
    Delete._resetStripeClient();
    await client.sRem(key.removing, this.user.uid);
    await Blog.remove(this.blog.id).catch(() => {});
    await User.remove(this.user.uid).catch(() => {});
  });

  it("clears a closed account that Stripe also shows as cancelled", async function () {
    const result = await removal.confirmRemoval(this.user.uid);

    expect(result.keep).toBeUndefined();
    expect(result.user.uid).toEqual(this.user.uid);
    expect(this.stripe.subscriptions.list).toHaveBeenCalledWith(
      jasmine.objectContaining({ customer: this.user.subscription.customer })
    );
  });

  it("keeps an account with a live Stripe subscription the cache missed", async function () {
    providerCheck._setStripe(
      stripeWith([
        { id: "sub_gone", status: "canceled" },
        { id: "sub_new", status: "active" },
      ])
    );

    const result = await removal.confirmRemoval(this.user.uid);

    expect(result.keep).toContain("sub_new is active");
  });

  it("keeps an account with a newer Stripe subscription cancelled within the month", async function () {
    providerCheck._setStripe(
      stripeWith([
        {
          id: "sub_gone",
          status: "canceled",
          current_period_end: seconds(Date.now() - MONTH - 2 * DAY),
        },
        {
          id: "sub_newer",
          status: "canceled",
          ended_at: seconds(Date.now() - 2 * DAY),
          current_period_end: seconds(Date.now() - 2 * DAY),
        },
      ])
    );

    expect((await removal.confirmRemoval(this.user.uid)).keep).toContain(
      "sub_newer ended"
    );
  });

  // Cancelled at once two months ago, with a year left on the period
  function cancelledEarly(latestInvoice) {
    return {
      id: "sub_gone",
      status: "canceled",
      ended_at: seconds(Date.now() - 2 * MONTH),
      current_period_end: seconds(Date.now() + 10 * MONTH),
      latest_invoice: latestInvoice,
    };
  }

  it("lets go an account whose unpaid renewal was cancelled at once", async function () {
    providerCheck._setStripe(
      stripeWith([
        cancelledEarly({
          id: "in_1",
          status: "void",
          billing_reason: "subscription_cycle",
        }),
      ])
    );

    expect((await removal.confirmRemoval(this.user.uid)).keep).toBeUndefined();
  });

  it("keeps an account cancelled at once until its paid period is over", async function () {
    providerCheck._setStripe(
      stripeWith([
        cancelledEarly({
          id: "in_1",
          status: "paid",
          billing_reason: "subscription_cycle",
        }),
      ])
    );

    expect((await removal.confirmRemoval(this.user.uid)).keep).toContain(
      "sub_gone ended"
    );
  });

  it("keeps a paid period whose last invoice was a voided proration", async function () {
    providerCheck._setStripe(
      stripeWith([
        cancelledEarly({
          id: "in_1",
          status: "void",
          billing_reason: "subscription_update",
        }),
      ])
    );

    expect((await removal.confirmRemoval(this.user.uid)).keep).toContain(
      "sub_gone ended"
    );
  });

  it("keeps an account whose Stripe subscription is paused", async function () {
    providerCheck._setStripe(
      stripeWith([
        {
          id: "sub_gone",
          status: "canceled",
          pause_collection: { behavior: "void" },
        },
      ])
    );

    expect((await removal.confirmRemoval(this.user.uid)).keep).toContain(
      "paused"
    );
  });

  it("keeps an account it has not warned", async function () {
    await client.del(key.deletionWarning(this.user.uid));

    const result = await removal.confirmRemoval(this.user.uid);

    expect(result.keep).toContain("not been warned");
    expect(this.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("keeps an account until the date its warning gave", async function () {
    await client.set(
      key.deletionWarning(this.user.uid),
      JSON.stringify({
        sentAt: Date.now() - DAY,
        deletesAt: this.deletesAt,
        deleteAfter: Date.now() + 6 * DAY,
      })
    );

    expect((await removal.confirmRemoval(this.user.uid)).keep).toContain(
      "deletion warning"
    );
  });

  it("does not warn an account Stripe would keep", async function () {
    await client.del(key.deletionWarning(this.user.uid));
    providerCheck._setStripe(
      stripeWith([
        { id: "sub_gone", status: "canceled" },
        { id: "sub_new", status: "active" },
      ])
    );
    spyOn(Email, "DELETION_WARNING");

    const user = await User.getById(this.user.uid);
    const result = await removal.warnOfDeletion(user, { overdue: false });

    expect(result.skipped).toContain("active");
    expect(Email.DELETION_WARNING).not.toHaveBeenCalled();
    expect(await client.exists(key.deletionWarning(this.user.uid))).toBe(0);
  });

  it("warns an account the providers would let go", async function () {
    await client.del(key.deletionWarning(this.user.uid));
    spyOn(Email, "DELETION_WARNING").and.returnValue(
      Promise.resolve([{ id: "<message@mailgun>" }])
    );

    const user = await User.getById(this.user.uid);
    const result = await removal.warnOfDeletion(user, { overdue: false });

    expect(result).toEqual({ sent: true });
    expect(Email.DELETION_WARNING).toHaveBeenCalledTimes(1);
  });

  it("keeps an account warned only of an earlier closure", async function () {
    await client.set(
      key.deletionWarning(this.user.uid),
      JSON.stringify({
        sentAt: Date.now() - 100 * DAY,
        deletesAt: this.deletesAt - 90 * DAY,
        deleteAfter: Date.now() - 93 * DAY,
      })
    );

    const result = await removal.confirmRemoval(this.user.uid);

    expect(result.keep).toContain("not been warned");
    expect(this.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("forgets the warning when the account reopens", async function () {
    await User.enable(this.user);

    expect(await client.exists(key.deletionWarning(this.user.uid))).toBe(0);
  });

  it("forgets the warning when the account closes again", async function () {
    await User.enable(this.user);
    await client.set(key.deletionWarning(this.user.uid), "{}");

    await User.disable(await User.getById(this.user.uid));

    expect(await client.exists(key.deletionWarning(this.user.uid))).toBe(0);
  });

  it("keeps the warning when a closed account is disabled again", async function () {
    await User.disable(await User.getById(this.user.uid));

    expect(await client.exists(key.deletionWarning(this.user.uid))).toBe(1);
  });

  it("keeps an open account", async function () {
    await User.set(this.user.uid, { isDisabled: false });

    expect((await removal.confirmRemoval(this.user.uid)).keep).toEqual(
      "the account is open"
    );
  });

  it("rejects, removing nothing, when Stripe can't be reached", async function () {
    this.stripe.subscriptions.list.and.callFake(() => ({
      autoPagingEach: async () => {
        throw new Error("Stripe is down");
      },
    }));

    await expectAsync(removal.confirmRemoval(this.user.uid)).toBeRejected();
    expect(await User.getById(this.user.uid)).toBeTruthy();
  });

  it("keeps a cancelled PayPal account whose paid period hasn't ended", async function () {
    await User.set(this.user.uid, {
      subscription: {},
      paypal: {
        id: "I-YEARLY",
        status: "CANCELLED",
        status_update_time: new Date(Date.now() - 2 * MONTH).toISOString(),
      },
    });

    // Warned of this closure, so only the PayPal check can keep it
    await client.set(
      key.deletionWarning(this.user.uid),
      JSON.stringify({
        sentAt: Date.now() - 8 * DAY,
        deletesAt: removal.deletionDueAt(await User.getById(this.user.uid)),
        deleteAfter: Date.now() - DAY,
      })
    );

    // A yearly plan that isn't in config, paid four months ago
    global.fetch.and.returnValue(
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          id: "I-YEARLY",
          status: "CANCELLED",
          plan_id: "P-NOT-IN-CONFIG",
          billing_info: {
            last_payment: {
              time: new Date(Date.now() - 4 * MONTH).toISOString(),
            },
          },
        }),
      })
    );

    const result = await removal.confirmRemoval(this.user.uid);

    expect(result.keep).toContain("paid through");
  });

  it("removes the account, its blogs and its Stripe customer, without a refund, and tells the customer", async function () {
    const user = (await removal.confirmRemoval(this.user.uid)).user;

    await removal.deleteAccount(user);

    expect(this.stripe.customers.del).toHaveBeenCalledWith(
      user.subscription.customer
    );
    expect(this.stripe.invoices.list).not.toHaveBeenCalled();
    expect(this.stripe.refunds.create).not.toHaveBeenCalled();
    expect(Email.DELETED).not.toHaveBeenCalled();
    expect(Email.DELETED_FIRST_PERIOD).not.toHaveBeenCalled();
    expect(Email.ACCOUNT_REMOVED).toHaveBeenCalledTimes(1);
    expect(Email.ACCOUNT_REMOVED).toHaveBeenCalledWith(
      "",
      jasmine.objectContaining({ email: user.email })
    );
    expect(await User.getById(user.uid)).toBeFalsy();
    expect(await Blog.get({ id: this.blog.id })).toBeFalsy();
    expect(await client.sIsMember(key.removing, user.uid)).toBeFalsy();
  });

  it("keeps the blogs when Stripe fails, and finishes the removal next time", async function () {
    const user = (await removal.confirmRemoval(this.user.uid)).user;

    this.stripe.customers.del.and.callFake(async () => {
      throw new Error("Stripe is down");
    });

    await expectAsync(removal.deleteAccount(user)).toBeRejected();

    expect(await User.getById(user.uid)).toBeTruthy();
    expect(await Blog.get({ id: this.blog.id })).toBeTruthy();
    expect(await removal.unfinished()).toContain(user.uid);
    expect(Email.ACCOUNT_REMOVED).not.toHaveBeenCalled();

    // The next run finishes it whatever its subscription now says
    await User.set(user.uid, { subscription: {} });
    this.stripe.customers.del.and.returnValue(
      Promise.resolve({ deleted: true })
    );

    const again = await removal.confirmRemoval(user.uid);
    expect(again.description).toEqual("finishing a removal cut short");

    await removal.deleteAccount(again.user);

    expect(await User.getById(user.uid)).toBeFalsy();
    expect(await removal.unfinished()).not.toContain(user.uid);
  });

  it("keeps an account paused after its removal was cut short", async function () {
    const user = (await removal.confirmRemoval(this.user.uid)).user;

    this.stripe.customers.del.and.callFake(async () => {
      throw new Error("Stripe is down");
    });

    await expectAsync(removal.deleteAccount(user)).toBeRejected();

    // The maintainer pauses it (scripts/user/pause-account.js) before the
    // next run
    await User.set(user.uid, {
      subscription: Object.assign({}, user.subscription, {
        pause_collection: { behavior: "void" },
      }),
    });

    expect((await removal.confirmRemoval(user.uid)).keep).toContain("paused");
    expect(await User.getById(user.uid)).toBeTruthy();
    expect(await Blog.get({ id: this.blog.id })).toBeTruthy();
  });

  it("cancels a PayPal subscription PayPal says is already cancelled", async function () {
    await User.set(this.user.uid, {
      paypal: { id: "I-STALE", status: "ACTIVE" },
    });

    global.fetch.and.returnValue(
      Promise.resolve({
        status: 422,
        ok: false,
        json: async () => ({
          name: "UNPROCESSABLE_ENTITY",
          details: [{ issue: "SUBSCRIPTION_STATUS_INVALID" }],
        }),
      })
    );

    await removal.deleteAccount(await User.getById(this.user.uid));

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.calls.argsFor(0)[0]).toContain("I-STALE/cancel");
    // Stripe too, not one or the other
    expect(this.stripe.customers.del).toHaveBeenCalled();
    expect(await User.getById(this.user.uid)).toBeFalsy();
  });
});
