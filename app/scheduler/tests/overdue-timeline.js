// A customer's renewal fails, and the daily lifecycle job runs on every day
// after it (twice, as a restart can make it), with the clock moved a day at
// a time. Unlike the job's own spec this runs the real overdue reminder,
// closure, deletion warning and removal checks against Redis: only Stripe
// (the open invoice and its final check) and the deletion itself are faked.
//
// The timeline it guards, from the renewal failing on day 0: a reminder on
// day 7, the account and its sites closed on day 30, the deletion warning a
// week before day 60, and the removal on day 60. Paying at any point stops
// it.
describe("overdue account timeline", function () {
  const job = require("../subscription-lifecycle");
  const config = require("../../config");
  const email = require("../../helper/email");
  const Blog = require("../../models/blog");
  const User = require("../../models/user");
  const client = require("../../models/client");
  const key = require("../../models/user/key");
  const removal = require("../../models/user/removal");
  const overdueSince = require("../../models/user/overdueSince");
  const deletionWarning = require("../../models/user/deletionWarning");
  const stripeWebhook = require("../../dashboard/webhooks/stripe_webhook");

  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;

  global.test.blog();

  beforeEach(async function () {
    const test = this;
    const suffix = Date.now() + "_" + Math.random().toString(36).slice(2);

    this.customer = "cus_timeline_" + suffix;
    this.subscriptionId = "sub_timeline_" + suffix;
    this.invoiceId = "in_timeline_" + suffix;

    // The renewal fails on day 0. Stripe has already moved the period on.
    this.start = Date.now();
    this.clock = this.start;
    this.day = 0;

    await User.set(this.user.uid, {
      subscription: {
        id: this.subscriptionId,
        customer: this.customer,
        status: "past_due",
        quantity: 1,
        plan: { amount: 600, interval: "month" },
        current_period_end: Math.floor((this.start + 30 * DAY) / 1000),
      },
    });

    spyOn(Date, "now").and.callFake(() => test.clock);

    this.environment = config.environment;
    config.environment = "production";

    // The only account the job sees. Once removed, the scan finds no
    // record for it and skips it, as for any deleted account.
    spyOn(User, "getAllIds").and.callFake(async () => [test.user.uid]);

    // Stripe: the failed renewal's invoice stays open until it is paid
    this.paid = false;
    spyOn(overdueSince, "firstOpenInvoice").and.callFake(async () =>
      test.paid
        ? null
        : {
            id: test.invoiceId,
            created: Math.floor(test.start / 1000),
            overdueAt: Math.floor(test.start / 1000),
          }
    );

    // Stripe's and PayPal's last word before a warning or a removal: they
    // would let the account go unless a spec says otherwise
    this.providers = null;
    spyOn(removal, "providerCheck").and.callFake(async () => test.providers);

    this.events = [];
    const record = (name) => test.events.push(test.day + " " + name);

    // The real deletion's bookkeeping, without Stripe: the account is in
    // the set of removals under way while its sites and record are
    // deleted, and a kill (failRemovals) leaves it there for the next run
    this.failRemovals = 0;
    this.removed = false;
    this.deleteAccount = spyOn(removal, "deleteAccount").and.callFake(
      async (user) => {
        await client.sAdd(key.removing, user.uid);

        if (test.failRemovals > 0) {
          test.failRemovals -= 1;
          record("removal cut short");
          throw new Error("killed");
        }

        // At the real time, so the sites' removal isn't dated weeks ahead
        Date.now.and.callThrough();
        try {
          for (const blogID of user.blogs) await Blog.remove(blogID);
          await User.remove(user.uid);
        } finally {
          Date.now.and.callFake(() => test.clock);
        }

        await client.sRem(key.removing, user.uid);
        test.removed = true;
        record("removed");
      }
    );

    // Every email, so none can leave whatever path sends it, and one this
    // timeline doesn't expect shows up in the events
    for (const name of Object.keys(email)) {
      if (typeof email[name] !== "function") continue;
      spyOn(email, name).and.callFake(async () => {
        record(name);
        // Mailgun accepted it, with a message id
        if (name === "DELETION_WARNING") return [{ id: "<warning@mailgun>" }];
      });
    }

    spyOn(console, "log");
    spyOn(console, "error");
  });

  // Before the shared user and blog are removed, which must happen at the
  // real time: a removal dated weeks ahead would look to other specs like
  // one still running
  afterEach(async function () {
    Date.now.and.callThrough();
    config.environment = this.environment;
    await client.sRem(key.removing, this.user.uid);
    await client.del([
      key.overdueReminderEmail(this.user.uid, this.invoiceId),
      key.recoveredEmail(this.user.uid, this.subscriptionId),
    ]);
    await deletionWarning.clear(this.user.uid);

    // Already deleted, so the shared teardown has nothing left to do
    if (this.removed) {
      this.user = null;
      this.blog = null;
    }
  });

  // Runs the job on each day up to and including the last, an hour into
  // the day, calling a day's hook first (day + 0.5 for one between them)
  async function days(test, last, hooks) {
    hooks = hooks || {};

    for (let day = 0; day <= last; day++) {
      test.day = day;
      test.clock = test.start + day * DAY + HOUR;
      if (hooks[day]) await hooks[day]();
      await job();
      // Between the day's two runs
      if (hooks[day + 0.5]) await hooks[day + 0.5]();
      await job();
    }
  }

  // The customer pays: Stripe's webhook stores the active subscription
  async function pay(test) {
    test.paid = true;
    await stripeWebhook.update_subscription(test.customer, {
      id: test.subscriptionId,
      customer: test.customer,
      status: "active",
      quantity: 1,
      plan: { amount: 600, interval: "month" },
      current_period_end: Math.floor((test.clock + 30 * DAY) / 1000),
    });
  }

  async function blogDisabled(test) {
    return Boolean((await Blog.get({ id: test.blog.id })).isDisabled);
  }

  it("reminds on day 7, closes on day 30, warns on day 53 and removes on day 60, once each", async function () {
    const test = this;
    const open = {};

    await days(this, 75, {
      29: async () => {
        open.before = !(await blogDisabled(test));
      },
      31: async () => {
        open.after = !(await blogDisabled(test));
      },
    });

    expect(this.events).toEqual([
      "7 OVERDUE_REMINDER",
      "30 OVERDUE_CLOSURE",
      "53 DELETION_WARNING",
      "60 removed",
      "60 USERS_REMOVED",
    ]);

    // The sites stay up through the grace period and go offline with the
    // account. The removal is what deletes them: nothing is exported or
    // archived first.
    expect(open.before).toBe(true);
    expect(open.after).toBe(false);
    expect(this.deleteAccount).toHaveBeenCalledTimes(1);
    const removedUser = this.deleteAccount.calls.argsFor(0)[0];
    expect(removedUser.uid).toBe(this.user.uid);
    expect(removedUser.isDisabled).toBe(true);
  });

  it("stops everything when the customer pays before the closure", async function () {
    await days(this, 75, { 20: () => pay(this) });

    expect(this.events).toEqual(["7 OVERDUE_REMINDER", "20 RECOVERED"]);
    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect((await User.getById(this.user.uid)).isDisabled).toBeFalsy();
    expect(await blogDisabled(this)).toBe(false);
  });

  it("reopens the account and its sites when the customer pays after the closure", async function () {
    await days(this, 75, { 45: () => pay(this) });

    expect(this.events).toEqual([
      "7 OVERDUE_REMINDER",
      "30 OVERDUE_CLOSURE",
      "45 RECOVERED",
    ]);
    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect((await User.getById(this.user.uid)).isDisabled).toBe(false);
    expect(await blogDisabled(this)).toBe(false);
  });

  it("cancels the removal when the customer pays after the deletion warning", async function () {
    await days(this, 75, { 57: () => pay(this) });

    expect(this.events).toEqual([
      "7 OVERDUE_REMINDER",
      "30 OVERDUE_CLOSURE",
      "53 DELETION_WARNING",
      "57 RECOVERED",
    ]);
    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect((await User.getById(this.user.uid)).isDisabled).toBe(false);

    // A later closure would be warned afresh
    expect(await deletionWarning.record(this.user.uid)).toBeNull();
  });

  it("never warns or removes an account Stripe shows paid, though the webhook was missed", async function () {
    const test = this;

    await days(this, 75, {
      // The payment went through, but the account still has the unpaid
      // subscription stored
      40: async () => {
        test.providers = "Stripe shows an active subscription";
      },
    });

    expect(this.events).toEqual(["7 OVERDUE_REMINDER", "30 OVERDUE_CLOSURE"]);
    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect(email.DELETION_WARNING).not.toHaveBeenCalled();
  });

  it("holds the closure until a week after a reminder that went out late", async function () {
    const test = this;
    let failing = true;

    // The reminder can't be sent until day 26
    email.OVERDUE_REMINDER.and.callFake(async () => {
      if (failing) throw new Error("Mailgun is down");
      test.events.push(test.day + " OVERDUE_REMINDER");
    });

    await days(this, 75, {
      26: async () => {
        failing = false;
      },
    });

    expect(this.events).toEqual([
      "26 OVERDUE_REMINDER",
      "33 OVERDUE_CLOSURE",
      "53 DELETION_WARNING",
      "60 removed",
      "60 USERS_REMOVED",
    ]);
  });

  describe("a removal cut short", function () {
    beforeEach(function () {
      this.failRemovals = 1;
    });

    it("is finished by the next run, and deletes the account once", async function () {
      await days(this, 75);

      expect(this.events).toEqual([
        "7 OVERDUE_REMINDER",
        "30 OVERDUE_CLOSURE",
        "53 DELETION_WARNING",
        "60 removal cut short",
        "60 USERS_REMOVED",
        "60 removed",
        "60 USERS_REMOVED",
      ]);

      expect(this.deleteAccount).toHaveBeenCalledTimes(2);
      expect(await User.getById(this.user.uid)).toBeNull();
      expect(await Blog.get({ id: this.blog.id })).toBeUndefined();
      expect(await removal.unfinished()).not.toContain(this.user.uid);
    });

    it("is not finished for a customer who has paid since", async function () {
      await days(this, 75, { 60.5: () => pay(this) });

      expect(this.events).toContain("60 removal cut short");
      expect(this.events).toContain("60 RECOVERED");
      expect(this.events).not.toContain("60 removed");
      expect(this.deleteAccount).toHaveBeenCalledTimes(1);
      expect((await User.getById(this.user.uid)).isDisabled).toBe(false);
      expect(await blogDisabled(this)).toBe(false);
    });

    it("is forgotten once the customer has paid", async function () {
      // Bug: confirmRemoval keeps a reopened account but leaves it in the
      // set of removals under way, so every daily run lists it as kept,
      // and if the account closes again it is removed as "finishing a
      // removal cut short", without the deletion warning (see TODO)
      pending("a reopened account stays in the set of removals under way");

      await days(this, 62, { 60.5: () => pay(this) });

      expect(await removal.unfinished()).not.toContain(this.user.uid);
    });
  });
});
