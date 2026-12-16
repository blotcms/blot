// A PayPal customer behind on payments gets the same grace period, emails
// and deletion schedule as a card customer
describe("PayPal overdue", function () {
  const subscriptionLifecycle = require("../subscriptionLifecycle");
  const paypalOverdue = require("../paypalOverdue");
  const extend = require("../extend");
  const key = require("../key");
  const client = require("../../client");
  const email = require("../../../helper/email");

  const DAY = 24 * 60 * 60 * 1000;
  const MONTH = subscriptionLifecycle.ONE_MONTH_MS;
  const YEAR = 365 * DAY;
  const PLAN = "P-TEST-YEARLY-44";
  const now = Date.now();

  let originalPlan;

  beforeEach(function () {
    // The price list reads the legacy plans' ids from the environment
    originalPlan = process.env.BLOT_PAYPAL_YEARLY_44;
    process.env.BLOT_PAYPAL_YEARLY_44 = PLAN;
  });

  afterEach(function () {
    if (originalPlan === undefined) delete process.env.BLOT_PAYPAL_YEARLY_44;
    else process.env.BLOT_PAYPAL_YEARLY_44 = originalPlan;
  });

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  // A yearly subscription whose last payment went through lastPaid ms ago
  // and whose renewal, due a year after it, failed
  function behind(status, missedAgo, extra) {
    const due = now - missedAgo;
    return Object.assign(
      {
        id: "I-BEHIND",
        status: status,
        plan_id: PLAN,
        billing_info: {
          last_payment: { time: iso(due - YEAR) },
          last_failed_payment: { time: iso(due + 10 * DAY) },
          failed_payments_count: 1,
          outstanding_balance: { value: "44.00", currency_code: "USD" },
        },
      },
      extra
    );
  }

  describe("paypalOverdueStartedAtMs", function () {
    it("counts from the payment that was missed, not the suspension", function () {
      const paypal = behind("SUSPENDED", 40 * DAY, {
        status_update_time: iso(now - DAY),
      });

      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(paypal)).toBe(
        now - 40 * DAY
      );
    });

    it("is overdue while PayPal is still retrying an ACTIVE subscription", function () {
      const paypal = behind("ACTIVE", 3 * DAY);
      paypal.billing_info.failed_payments_count = 0;
      paypal.billing_info.last_failed_payment.time = iso(now - 3 * DAY);

      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(paypal)).toBe(
        now - 3 * DAY
      );
    });

    it("is not overdue once a later payment went through", function () {
      const paypal = behind("ACTIVE", 40 * DAY);
      paypal.billing_info.failed_payments_count = 0;
      paypal.billing_info.last_payment.time = iso(now - DAY);

      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(paypal)).toBeNull();
    });

    it("does not let an old last payment put the start months back", function () {
      // Paid three years ago, then a failure three days ago: the due date
      // the last payment gives is two years back
      const paypal = behind("ACTIVE", 0);
      paypal.billing_info.last_payment.time = iso(now - 3 * YEAR);
      paypal.billing_info.last_failed_payment.time = iso(now - 3 * DAY);

      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(paypal)).toBe(
        now - 18 * DAY
      );
    });

    it("is not overdue when suspended by hand, with nothing missed", function () {
      const paypal = {
        status: "SUSPENDED",
        plan_id: PLAN,
        billing_info: { last_payment: { time: iso(now - DAY) } },
      };

      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(paypal)).toBeNull();
      expect(
        subscriptionLifecycle.shouldDisableFromPaypalSubscription(paypal)
      ).toBe(true);
    });
  });

  describe("schedule", function () {
    it("keeps the sites up when PayPal suspends for missed payments", function () {
      const paypal = behind("SUSPENDED", 20 * DAY);

      expect(
        subscriptionLifecycle.shouldDisableFromPaypalSubscription(paypal)
      ).toBe(false);
      expect(
        subscriptionLifecycle.cancellationDetails({ paypal: paypal }).cancelled
      ).toBe(false);
    });

    it("closes at 30 days and deletes at 60, like a card", function () {
      const user = { subscription: {}, paypal: behind("SUSPENDED", 0) };
      const start = now;

      expect(
        subscriptionLifecycle.overdueDetails(user, start + 29 * DAY).phase
      ).toBe("grace_active");
      expect(
        subscriptionLifecycle.overdueDetails(user, start + MONTH).phase
      ).toBe("disabled_grace");
      expect(
        subscriptionLifecycle.overdueDetails(user, start + 2 * MONTH).phase
      ).toBe("deletion_flow");
    });

    it("leaves a Stripe customer's old PayPal record alone", function () {
      const user = {
        subscription: { customer: "cus_1", status: "active" },
        paypal: behind("SUSPENDED", 90 * DAY),
      };

      expect(subscriptionLifecycle.overdueDetails(user, now).overdue).toBe(
        false
      );
    });

    it("treats a customer who left Stripe for PayPal as overdue, not cancelled", function () {
      const user = {
        blogs: ["a"],
        subscription: {
          customer: "cus_old",
          status: "canceled",
          current_period_end: Math.floor((now - YEAR) / 1000),
        },
        paypal: behind("SUSPENDED", 5 * DAY),
      };

      expect(subscriptionLifecycle.paypalIsCurrent(user)).toBe(true);
      expect(subscriptionLifecycle.cancellationDetails(user).cancelled).toBe(
        false
      );

      const overdue = subscriptionLifecycle.overdueDetails(user, now);
      expect(overdue.overdue).toBe(true);
      expect(overdue.provider).toBe("paypal");
      expect(overdue.phase).toBe("grace_active");

      const extended = extend(JSON.parse(JSON.stringify(user)));
      expect(extended.isDisabled).toBeUndefined();
      expect(extended.usesPaypal).toBe(true);
      expect(extended.needsToPay).toBe(true);
    });

    it("leaves a suspended PayPal record alone while Stripe is the plan", function () {
      const user = {
        subscription: { customer: "cus_1", status: "past_due" },
        paypal: behind("SUSPENDED", 5 * DAY),
      };

      expect(subscriptionLifecycle.paypalIsCurrent(user)).toBe(false);
    });

    it("sends the customer to the overdue payment page", function () {
      const user = extend({
        blogs: ["a"],
        subscription: {},
        paypal: behind("SUSPENDED", 5 * DAY),
      });

      expect(user.needsToPay).toBe(true);
      expect(user.isPastDue).toBe(true);
    });

    it("keeps an ACTIVE PayPal customer who is paid up out of it", function () {
      const paypal = behind("ACTIVE", 40 * DAY);
      paypal.billing_info.failed_payments_count = 0;
      paypal.billing_info.last_payment.time = iso(now - DAY);
      paypal.billing_info.next_billing_time = iso(now + YEAR - DAY);

      const user = extend({ blogs: ["a"], subscription: {}, paypal: paypal });

      expect(user.needsToPay).toBeUndefined();
    });
  });

  describe("emails", function () {
    const uid = "user_paypal_overdue_test";

    function user(missedAgo, extra) {
      return Object.assign(
        {
          uid: uid,
          blogs: ["a"],
          isDisabled: false,
          subscription: {},
          paypal: behind("SUSPENDED", missedAgo),
        },
        extra
      );
    }

    async function clear(missedAgo) {
      const startedAt = now - missedAgo;
      await client.del([
        key.paypalOverdueEpisode(uid, "I-BEHIND"),
        key.paypalOverdueEmail(uid, "I-BEHIND", startedAt),
        key.overdueReminderEmail(uid, "paypal-I-BEHIND-" + startedAt),
      ]);
    }

    it("tells the customer once however PayPal's retries move the dates", async function () {
      // No plan in the price list, so the start is the last failure, which
      // each retry moves
      const retried = user(12 * DAY);
      delete retried.paypal.plan_id;
      retried.paypal.billing_info.last_failed_payment.time = iso(
        now - 12 * DAY
      );

      expect(await paypalOverdue.sendFirst(retried, now)).toBe(true);

      retried.paypal.billing_info.last_failed_payment.time = iso(now - 7 * DAY);
      expect(await paypalOverdue.sendFirst(retried, now + 5 * DAY)).toBe(false);

      retried.paypal.billing_info.last_failed_payment.time = iso(now - 2 * DAY);
      expect(await paypalOverdue.sendFirst(retried, now + 10 * DAY)).toBe(
        false
      );

      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);

      // The reminder keys on the same start
      expect(await paypalOverdue.sendReminder(retried, now + 7 * DAY)).toBe(
        true
      );
    });

    it("tells the customer again about a later missed payment", async function () {
      expect(await paypalOverdue.sendFirst(user(12 * DAY), now)).toBe(true);

      // Paid, then the next one missed: PayPal shows it paid up first
      await paypalOverdue.endEpisode(uid, "I-BEHIND");

      const later = user(12 * DAY);
      delete later.paypal.plan_id;
      later.paypal.billing_info.last_failed_payment.time = iso(now + MONTH);

      expect(await paypalOverdue.sendFirst(later, now + MONTH)).toBe(true);
      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(2);

      await client.del(key.paypalOverdueEmail(uid, "I-BEHIND", now + MONTH));
    });

    beforeEach(async function () {
      await clear(12 * DAY);
      spyOn(email, "PAYPAL_OVERDUE").and.returnValue(Promise.resolve());
      spyOn(email, "OVERDUE_REMINDER").and.returnValue(Promise.resolve());
    });

    afterEach(async function () {
      await clear(12 * DAY);
    });

    it("tells the customer once per missed payment, with the dates", async function () {
      expect(await paypalOverdue.sendFirst(user(12 * DAY), now)).toBe(true);
      expect(await paypalOverdue.sendFirst(user(12 * DAY), now + DAY)).toBe(
        false
      );

      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
      const locals = email.PAYPAL_OVERDUE.calls.argsFor(0)[1];
      expect(locals.sites).toBe("your site");
      expect(locals.dates.closes).toBe(
        require("../../../helper/prettyDate")(now - 12 * DAY + MONTH)
      );
    });

    it("sends it again when a failed send is retried", async function () {
      email.PAYPAL_OVERDUE.and.callFake(async function () {
        throw new Error("Mailgun is down");
      });

      await expectAsync(
        paypalOverdue.sendFirst(user(12 * DAY), now)
      ).toBeRejected();

      email.PAYPAL_OVERDUE.and.returnValue(Promise.resolve());

      expect(await paypalOverdue.sendFirst(user(12 * DAY), now)).toBe(true);
    });

    it("reminds a week after the first email, once", async function () {
      await paypalOverdue.sendFirst(user(12 * DAY), now);

      expect(await paypalOverdue.sendReminder(user(12 * DAY), now + DAY)).toBe(
        false
      );
      expect(
        await paypalOverdue.sendReminder(user(12 * DAY), now + 7 * DAY)
      ).toBe(true);
      expect(
        await paypalOverdue.sendReminder(user(12 * DAY), now + 8 * DAY)
      ).toBe(false);

      expect(email.OVERDUE_REMINDER).toHaveBeenCalledTimes(1);
    });

    it("emails nobody once the account is closed or paid up", async function () {
      expect(
        await paypalOverdue.sendFirst(user(12 * DAY, { isDisabled: true }), now)
      ).toBe(false);

      const paid = user(12 * DAY);
      paid.paypal.status = "ACTIVE";
      paid.paypal.billing_info.failed_payments_count = 0;
      paid.paypal.billing_info.last_payment.time = iso(now);

      expect(await paypalOverdue.sendFirst(paid, now)).toBe(false);
      expect(email.PAYPAL_OVERDUE).not.toHaveBeenCalled();
    });
  });
});
