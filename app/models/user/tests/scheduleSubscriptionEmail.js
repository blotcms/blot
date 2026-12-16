describe("scheduleSubscriptionEmail", function () {
  const email = require("helper/email");
  const client = require("models/client");
  const User = require("models/user");
  const subscriptionEmail = require("models/user/scheduleSubscriptionEmail");

  const DAY = 24 * 60 * 60;
  const now = 1700000000000; // fixed clock, ms
  const nowSeconds = Math.floor(now / 1000);

  // A subscription whose period ends `daysLeft` days from `now`
  function subscription(daysLeft, extra) {
    const periodEnd = nowSeconds + daysLeft * DAY;
    return Object.assign(
      {
        status: "active",
        plan: { interval: "year" },
        created: periodEnd - 200 * DAY,
        current_period_start: periodEnd - 365 * DAY,
        current_period_end: periodEnd,
      },
      extra || {}
    );
  }

  function decide(sub) {
    return subscriptionEmail.decide({ subscription: sub }, now);
  }

  describe("decide", function () {
    it("sends a renewal email for an annual plan inside the window", function () {
      const sub = subscription(5);
      expect(decide(sub)).toEqual({
        name: "UPCOMING_RENEWAL",
        periodEnd: sub.current_period_end,
      });
    });

    it("is due exactly 8 days before the period ends", function () {
      expect(decide(subscription(8)).name).toBe("UPCOMING_RENEWAL");
    });

    it("sends nothing outside the 8 day window", function () {
      expect(decide(subscription(9))).toBe(null);
    });

    it("sends nothing once the period has ended", function () {
      expect(decide(subscription(0))).toBe(null);
      expect(decide(subscription(-1))).toBe(null);
    });

    it("sends an expiry email when the subscription will cancel", function () {
      expect(decide(subscription(5, { cancel_at_period_end: true })).name).toBe(
        "UPCOMING_EXPIRY"
      );
    });

    it("sends nothing for an inactive subscription", function () {
      expect(decide(subscription(5, { status: "canceled" }))).toBe(null);
      expect(decide(subscription(5, { status: "past_due" }))).toBe(null);
    });

    it("sends nothing without a subscription or period end", function () {
      expect(subscriptionEmail.decide({}, now)).toBe(null);
      expect(subscriptionEmail.decide(null, now)).toBe(null);
      expect(decide({ status: "active" })).toBe(null);
    });

    it("sends the first monthly renewal email", function () {
      const periodEnd = nowSeconds + 5 * DAY;
      const sub = subscription(5, {
        plan: { interval: "month" },
        created: periodEnd - 30 * DAY,
        current_period_start: periodEnd - 30 * DAY,
      });
      expect(decide(sub).name).toBe("UPCOMING_MONTHLY_FIRST_RENEWAL");
    });

    it("skips later monthly renewals", function () {
      const periodEnd = nowSeconds + 5 * DAY;
      const sub = subscription(5, {
        plan: { interval: "month" },
        created: periodEnd - 90 * DAY,
        current_period_start: periodEnd - 30 * DAY,
      });
      expect(decide(sub)).toBe(null);
    });
  });

  // PayPal annual subscribers get the renewal email a week before, as
  // pricing.html promises
  describe("decide for PayPal", function () {
    const YEARLY = "P-TEST-YEARLY-44";
    const MONTHLY = "P-TEST-MONTHLY-4";
    let originalEnv;

    beforeEach(function () {
      originalEnv = {
        BLOT_PAYPAL_MONTHLY_4: process.env.BLOT_PAYPAL_MONTHLY_4,
        BLOT_PAYPAL_YEARLY_44: process.env.BLOT_PAYPAL_YEARLY_44,
      };
      process.env.BLOT_PAYPAL_MONTHLY_4 = MONTHLY;
      process.env.BLOT_PAYPAL_YEARLY_44 = YEARLY;
    });

    afterEach(function () {
      for (const name in originalEnv) {
        if (originalEnv[name] === undefined) delete process.env[name];
        else process.env[name] = originalEnv[name];
      }
    });

    function paypal(daysLeft, extra) {
      const next = now + daysLeft * DAY * 1000;
      return Object.assign(
        {
          id: "I-RENEWS",
          status: "ACTIVE",
          plan_id: YEARLY,
          quantity: "1",
          billing_info: {
            next_billing_time: new Date(next).toISOString(),
            last_payment: {
              time: new Date(next - 365 * DAY * 1000).toISOString(),
            },
            failed_payments_count: 0,
          },
        },
        extra || {}
      );
    }

    function decidePaypal(record, subscription) {
      return subscriptionEmail.decide(
        { subscription: subscription || {}, paypal: record },
        now
      );
    }

    it("sends the renewal email to an annual subscriber a week before", function () {
      const record = paypal(5);
      expect(decidePaypal(record)).toEqual({
        name: "UPCOMING_RENEWAL",
        periodEnd: Math.floor(
          Date.parse(record.billing_info.next_billing_time) / 1000
        ),
      });
      expect(decidePaypal(paypal(8)).name).toBe("UPCOMING_RENEWAL");
    });

    it("waits until the week before", function () {
      expect(decidePaypal(paypal(9))).toBe(null);
    });

    it("skips monthly, cancelled, suspended and overdue subscriptions", function () {
      expect(decidePaypal(paypal(5, { plan_id: MONTHLY }))).toBe(null);
      expect(decidePaypal(paypal(5, { status: "CANCELLED" }))).toBe(null);
      expect(decidePaypal(paypal(5, { status: "SUSPENDED" }))).toBe(null);

      const overdue = paypal(5);
      overdue.billing_info.failed_payments_count = 1;
      expect(decidePaypal(overdue)).toBe(null);
    });

    it("leaves a Stripe customer's old PayPal record to Stripe", function () {
      expect(
        decidePaypal(paypal(5, { status: "CANCELLED" }), subscription(30))
      ).toBe(null);
    });
  });

  describe("scan", function () {
    global.test.user();

    beforeEach(function () {
      this.sends = [];
      this.periodEnds = [];
      const sends = this.sends;
      [
        "UPCOMING_RENEWAL",
        "UPCOMING_EXPIRY",
        "UPCOMING_MONTHLY_FIRST_RENEWAL",
      ].forEach(function (name) {
        spyOn(email, name).and.callFake(async function (uid) {
          sends.push([name, uid]);
        });
      });
    });

    afterEach(async function () {
      for (const periodEnd of this.periodEnds) {
        await client.del(subscriptionEmail.sentKey(this.user.uid, periodEnd));
        await client.del(
          subscriptionEmail.sendingKey(this.user.uid, periodEnd)
        );
      }
    });

    function setUser(uid, updates) {
      return User.set(uid, updates);
    }

    function mine(spec) {
      return spec.sends.filter(function (send) {
        return send[1] === spec.user.uid;
      });
    }

    it("asks PayPal for a renewal date it doesn't have, rather than skip the subscriber", async function () {
      const uid = this.user.uid;
      const previous = process.env.BLOT_PAYPAL_YEARLY_44;
      process.env.BLOT_PAYPAL_YEARLY_44 = "P-TEST-YEARLY-44";

      const next = now + 5 * DAY * 1000;
      const periodEnd = Math.floor(next / 1000);
      this.periodEnds.push(periodEnd);

      const record = {
        id: "I-NO-NEXT-" + uid,
        status: "ACTIVE",
        plan_id: "P-TEST-YEARLY-44",
        quantity: "1",
        billing_info: {},
      };

      await setUser(uid, { subscription: {}, paypal: record });

      const webhook = require("dashboard/webhooks/paypal_webhook");
      spyOn(webhook, "updateSubscription").and.callFake(async function () {
        const refreshed = Object.assign({}, record, {
          billing_info: { next_billing_time: new Date(next).toISOString() },
        });
        await setUser(uid, { paypal: refreshed });
        return refreshed;
      });

      try {
        await subscriptionEmail.scan(now);
      } finally {
        if (previous === undefined) delete process.env.BLOT_PAYPAL_YEARLY_44;
        else process.env.BLOT_PAYPAL_YEARLY_44 = previous;
      }

      expect(webhook.updateSubscription).toHaveBeenCalledWith(record.id);
      expect(mine(this)).toEqual([["UPCOMING_RENEWAL", uid]]);
    });

    it("sends once per user per period even when run twice", async function () {
      const uid = this.user.uid;
      const sub = subscription(5);
      this.periodEnds.push(sub.current_period_end);

      await setUser(uid, { subscription: sub });

      await subscriptionEmail.scan(now);
      await subscriptionEmail.scan(now);

      expect(mine(this)).toEqual([["UPCOMING_RENEWAL", uid]]);
    });

    it("sends once when two runs happen at the same time", async function () {
      const uid = this.user.uid;
      const sub = subscription(5);
      this.periodEnds.push(sub.current_period_end);

      await setUser(uid, { subscription: sub });
      await Promise.all([
        subscriptionEmail.sendForUser(uid, now),
        subscriptionEmail.sendForUser(uid, now),
      ]);

      expect(this.sends.length).toBe(1);
    });

    it("sends again for the next billing period", async function () {
      const uid = this.user.uid;
      const first = subscription(5);
      const second = subscription(5 + 365);
      this.periodEnds.push(first.current_period_end, second.current_period_end);

      await setUser(uid, { subscription: first });
      await subscriptionEmail.sendForUser(uid, now);
      await setUser(uid, { subscription: second });
      await subscriptionEmail.sendForUser(uid, now + 365 * DAY * 1000);

      expect(this.sends.length).toBe(2);
    });

    it("clears its claim when the send fails so the next scan retries", async function () {
      const uid = this.user.uid;
      const sub = subscription(5);
      this.periodEnds.push(sub.current_period_end);

      await setUser(uid, { subscription: sub });

      email.UPCOMING_RENEWAL.and.callFake(async function () {
        throw new Error("mail is down");
      });

      let failed = false;
      try {
        await subscriptionEmail.sendForUser(uid, now);
      } catch (err) {
        failed = true;
      }
      expect(failed).toBe(true);

      email.UPCOMING_RENEWAL.and.callFake(async function () {});

      expect(await subscriptionEmail.sendForUser(uid, now)).toBe(
        "UPCOMING_RENEWAL"
      );
    });

    it("can resend after a crash between the send and the durable marker, once the claim expires", async function () {
      const uid = this.user.uid;
      const sub = subscription(5);
      this.periodEnds.push(sub.current_period_end);

      await setUser(uid, { subscription: sub });
      // Simulate a process that sent, then died before setting the durable
      // marker: only a claim remains. Its TTL is long enough that a slow
      // runner cannot expire it before the first call; it is shortened below
      // to stand in for the wait.
      const claim = subscriptionEmail.sendingKey(uid, sub.current_period_end);
      await client.set(claim, "1", { PX: 30 * 1000 });

      expect(await subscriptionEmail.sendForUser(uid, now)).toBe(null);
      await client.pExpire(claim, 100);

      let resent = null;
      for (let i = 0; i < 100 && !resent; i++) {
        await new Promise(function (r) {
          setTimeout(r, 100);
        });
        resent = await subscriptionEmail.sendForUser(uid, now);
      }
      expect(resent).toBe("UPCOMING_RENEWAL");
      expect(await subscriptionEmail.sendForUser(uid, now)).toBe(null);
    });

    it("sends nothing to users outside the window", async function () {
      await setUser(this.user.uid, { subscription: subscription(30) });

      await subscriptionEmail.scan(now);

      expect(mine(this)).toEqual([]);
    });
  });
});
