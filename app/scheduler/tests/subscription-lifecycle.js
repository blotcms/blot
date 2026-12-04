describe("scheduler subscription-lifecycle", function () {
  const job = require("../subscription-lifecycle");
  const config = require("config");
  const email = require("helper/email");
  const User = require("models/user");
  const removal = require("models/user/removal");
  const overdueReminder = require("models/user/overdueReminder");
  const subscriptionLifecycle = require("models/user/subscriptionLifecycle");

  const DAY = 24 * 60 * 60 * 1000;
  const MONTH = subscriptionLifecycle.ONE_MONTH_MS;

  function seconds(ms) {
    return Math.floor(ms / 1000);
  }

  // Cancelled, and the paid period ended long enough ago to be removed
  function cancelled(uid, extra) {
    return Object.assign(
      {
        uid: uid,
        email: uid + "@example.com",
        isDisabled: true,
        subscription: {
          status: "canceled",
          current_period_end: seconds(Date.now() - MONTH - 2 * DAY),
        },
      },
      extra
    );
  }

  // Unpaid for long enough to be removed
  function overdue(uid, extra) {
    return Object.assign(
      {
        uid: uid,
        email: uid + "@example.com",
        isDisabled: true,
        subscription: {
          status: "unpaid",
          current_period_end: seconds(Date.now() - 2 * MONTH - 2 * DAY),
        },
      },
      extra
    );
  }

  function active(uid) {
    return {
      uid: uid,
      email: uid + "@example.com",
      isDisabled: false,
      subscription: {
        status: "active",
        current_period_end: seconds(Date.now() + 10 * DAY),
      },
    };
  }

  beforeEach(function () {
    const context = this;

    this.environment = config.environment;
    config.environment = "production";

    this.users = {};

    // Reads go through getById, so a spec can change an account between the
    // scan and the removal by returning something else on a later read
    this.reads = {};
    this.onRead = null;

    spyOn(User, "getAllIds").and.callFake(async function () {
      return Object.keys(context.users);
    });

    spyOn(User, "getById").and.callFake(async function (uid) {
      context.reads[uid] = (context.reads[uid] || 0) + 1;
      if (context.onRead) {
        const replaced = context.onRead(uid, context.reads[uid]);
        if (replaced !== undefined) return replaced;
      }
      const user = context.users[uid];
      return user ? JSON.parse(JSON.stringify(user)) : null;
    });

    spyOn(User, "disable").and.callFake(async function (user) {
      context.users[user.uid].isDisabled = true;
    });

    // No Stripe lookups: when an account went overdue comes from its
    // cached period end
    spyOn(removal, "overdueFor").and.callFake(async function (user) {
      if (removal.isPaused(user))
        return { overdue: false, startedAt: null, phase: null };
      return subscriptionLifecycle.overdueDetails(user, Date.now());
    });

    // The real one also asks Stripe and PayPal (see the removal specs). This
    // stand-in re-reads through the getById spy and applies the same rules.
    spyOn(removal, "confirmRemoval").and.callFake(async function (uid) {
      const user = await User.getById(uid);
      if (!user) return { keep: "the account no longer exists" };
      if (!user.isDisabled) return { keep: "the account is open" };
      if (context.unfinished.includes(uid) && !removal.isPaused(user))
        return { user: user, description: "finishing a removal cut short" };
      const candidate = removal.removalCandidate(
        user,
        await removal.overdueFor(user)
      );
      if (!candidate) return { keep: "no longer due for removal" };
      return { user: user, description: candidate.description };
    });

    this.unfinished = [];
    spyOn(removal, "unfinished").and.callFake(async function () {
      return context.unfinished.slice();
    });

    this.deleteAccount = spyOn(removal, "deleteAccount").and.callFake(
      async function (user) {
        delete context.users[user.uid];
      }
    );

    spyOn(email, "USERS_REMOVED").and.returnValue(Promise.resolve());
    spyOn(email, "USERS_DUE_FOR_REMOVAL").and.returnValue(Promise.resolve());
    spyOn(email, "OVERDUE_CLOSURE");
    spyOn(email, "CLOSED");
    this.reminder = spyOn(overdueReminder, "send").and.returnValue(
      Promise.resolve(false)
    );
    spyOn(console, "log");
  });

  afterEach(function () {
    config.environment = this.environment;
  });

  function removedUids(context) {
    return context.deleteAccount.calls.allArgs().map((args) => args[0].uid);
  }

  it("removes closed accounts past their grace period and emails a summary", async function () {
    this.users.a = cancelled("a");
    this.users.b = overdue("b");
    this.users.c = active("c");

    await job();

    expect(removedUids(this).sort()).toEqual(["a", "b"]);
    expect(email.USERS_REMOVED).toHaveBeenCalledTimes(1);

    const locals = email.USERS_REMOVED.calls.argsFor(0)[1];
    expect(locals.count).toEqual(2);
    expect(locals.singular).toBe(false);
    expect(locals.removed.map((u) => u.email).sort()).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(locals.failed).toEqual([]);
    expect(email.USERS_DUE_FOR_REMOVAL).not.toHaveBeenCalled();
  });

  it("never removes a paying or paused account", async function () {
    this.users.active = active("active");
    this.users.paused = cancelled("paused");
    this.users.paused.subscription.pause_collection = { behavior: "void" };
    this.users.trialing = cancelled("trialing");
    this.users.trialing.subscription.status = "trialing";

    await job();

    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect(email.USERS_REMOVED).not.toHaveBeenCalled();
  });

  it("closes an account it finds open, and removes it only on a later run", async function () {
    this.users.a = cancelled("a", { isDisabled: false });
    this.users.b = overdue("b", { isDisabled: false });

    await job();

    expect(User.disable).toHaveBeenCalledTimes(2);
    expect(email.OVERDUE_CLOSURE).toHaveBeenCalledWith(
      "b",
      jasmine.any(Object)
    );
    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect(email.USERS_REMOVED).not.toHaveBeenCalled();

    await job();

    expect(removedUids(this).sort()).toEqual(["a", "b"]);
  });

  it("leaves an account that paid or was reopened after the scan", async function () {
    this.users.paid = overdue("paid");
    this.users.reopened = cancelled("reopened");
    this.users.gone = cancelled("gone");
    this.users.kept = cancelled("kept");

    // The scan is the first read of each account, the check before
    // removal the second
    this.onRead = function (uid, read) {
      if (read < 2) return;
      if (uid === "paid") return active("paid");
      if (uid === "reopened")
        return cancelled("reopened", { isDisabled: false });
      if (uid === "gone") return null;
    };

    await job();

    expect(removedUids(this)).toEqual(["kept"]);

    const locals = email.USERS_REMOVED.calls.argsFor(0)[1];
    expect(locals.count).toEqual(1);
    expect(locals.kept.length).toEqual(3);
  });

  it("finishes a removal an earlier run left unfinished", async function () {
    // Its Stripe customer is gone, so it looks neither cancelled nor overdue
    this.users.half = active("half");
    this.users.half.isDisabled = true;
    this.unfinished = ["half"];

    await job();

    expect(removedUids(this)).toEqual(["half"]);
    expect(email.USERS_REMOVED.calls.argsFor(0)[1].removed[0].email).toEqual(
      "half@example.com"
    );
  });

  it("removes nothing when it finds more accounts than its limit", async function () {
    for (let i = 0; i < 26; i++) this.users["u" + i] = cancelled("u" + i);

    await job();

    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect(email.USERS_REMOVED).not.toHaveBeenCalled();
    expect(email.USERS_DUE_FOR_REMOVAL).toHaveBeenCalledTimes(1);

    const locals = email.USERS_DUE_FOR_REMOVAL.calls.argsFor(0)[1];
    expect(locals.count).toEqual(26);
    expect(locals.held).toContain("limit of 25");
  });

  it("removes up to its limit", async function () {
    for (let i = 0; i < 25; i++) this.users["u" + i] = cancelled("u" + i);

    await job();

    expect(this.deleteAccount).toHaveBeenCalledTimes(25);
    expect(email.USERS_DUE_FOR_REMOVAL).not.toHaveBeenCalled();
  });

  it("removes nothing outside production", async function () {
    config.environment = "development";
    this.users.a = cancelled("a");

    await job();

    expect(this.deleteAccount).not.toHaveBeenCalled();
    expect(email.USERS_DUE_FOR_REMOVAL).toHaveBeenCalledTimes(1);
    expect(email.USERS_DUE_FOR_REMOVAL.calls.argsFor(0)[1].held).toContain(
      "Only production"
    );
  });

  it("carries on past an account it fails to remove and reports it", async function () {
    this.users.a = cancelled("a");
    this.users.b = cancelled("b");

    const context = this;
    this.deleteAccount.and.callFake(async function (user) {
      if (user.uid === "a") throw new Error("Stripe is down");
      delete context.users[user.uid];
    });

    await job();

    const locals = email.USERS_REMOVED.calls.argsFor(0)[1];
    expect(locals.removed.map((u) => u.email)).toEqual(["b@example.com"]);
    expect(locals.failed.length).toEqual(1);
    expect(locals.failed[0].email).toEqual("a@example.com");
    expect(locals.failed[0].error).toEqual("Stripe is down");

    // Still there for the next run
    expect(this.users.a).toBeDefined();
  });

  it("skips an account whose overdue status it cannot check", async function () {
    this.users.a = cancelled("a");
    this.users.b = cancelled("b");

    removal.overdueFor.and.callFake(async function (user) {
      if (user.uid === "a") throw new Error("Stripe lookup failed");
      return subscriptionLifecycle.overdueDetails(user, Date.now());
    });

    await job();

    expect(removedUids(this)).toEqual(["b"]);
  });

  it("does not fail when the summary email fails", async function () {
    this.users.a = cancelled("a");
    email.USERS_REMOVED.and.callFake(async () => {
      throw new Error("mailgun");
    });

    await expectAsync(job()).toBeResolved();
    expect(removedUids(this)).toEqual(["a"]);
  });

  it("offers each open account the overdue reminder", async function () {
    this.users = { paying: active("paying") };

    await job();

    expect(this.reminder).toHaveBeenCalledTimes(1);
    expect(this.reminder.calls.argsFor(0)[0].uid).toBe("paying");
  });

  it("sends no reminder to an account it is closing", async function () {
    this.users = {
      closing: overdue("closing", {
        isDisabled: false,
        subscription: {
          status: "unpaid",
          current_period_end: seconds(Date.now() - MONTH - 2 * DAY),
        },
      }),
    };

    await job();

    expect(email.OVERDUE_CLOSURE).toHaveBeenCalledWith(
      "closing",
      jasmine.any(Object)
    );
    expect(this.reminder).not.toHaveBeenCalled();
  });

  it("carries on when the reminder fails", async function () {
    this.users = { a: active("a"), b: active("b") };
    this.reminder.and.callFake(async () => {
      throw new Error("Stripe is down");
    });

    await job();

    expect(this.reminder).toHaveBeenCalledTimes(2);
  });
});
