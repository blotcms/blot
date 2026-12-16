// A PayPal customer whose renewal fails, from PayPal's webhook to paying on
// the overdue payment page and the checks before removal, against a fake
// PayPal served over HTTP (tests/util/fakePaypal), so every request Blot
// makes to PayPal goes through the real code
describe("PayPal overdue payments against a fake PayPal", function () {
  global.test.user();
  global.test.timeout(60 * 1000);

  const Express = require("express");
  const config = require("../../../config");
  const User = require("..");
  const client = require("../../client");
  const email = require("../../../helper/email");
  const key = require("../key");
  const subscriptionLifecycle = require("../subscriptionLifecycle");
  const deletionDates = require("../deletionDates");
  const deletionWarning = require("../deletionWarning");
  const overdueReminder = require("../overdueReminder");
  const paypalCapture = require("../paypalCapture");
  const providerCheck = require("../providerCheck");
  const removal = require("../removal");
  const message = require("../../../dashboard/util/message");
  const lifecycleJob = require("../../../scheduler/subscription-lifecycle");
  const fakePaypal = require("./util/fakePaypal");

  const DAY = 24 * 60 * 60 * 1000;
  const MONTH = subscriptionLifecycle.ONE_MONTH_MS;
  const PLAN = "P-TEST-E2E-MONTHLY-4";
  const PAGE = "/sites/account/pay-subscription";
  const CREDENTIALS = {
    clientID: "fake-client",
    secret: "fake-secret",
    webhookID: "WH-FAKE",
  };

  const fake = fakePaypal(CREDENTIALS);
  const sessions = {};
  let apiBase, server, origin;

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  beforeAll(async function () {
    apiBase = await fake.start();

    // The webhook, and the overdue payment page as the dashboard mounts it
    // for the signed-in customer named by a header
    const app = Express();

    app.use("/webhook", require("../../../dashboard/webhooks/paypal_webhook"));

    app.use(
      PAGE,
      async function (req, res, next) {
        const uid = req.get("x-test-uid");
        req.session = sessions[uid] = sessions[uid] || {};
        req.user = User.extend(await User.getById(uid));
        res.render = function (view, locals) {
          res.json({ view: view, locals: locals });
        };
        next();
      },
      message.middleware,
      require("../../../dashboard/account/pay-subscription-paypal")
    );

    app.use(function (err, req, res, next) {
      console.error("Test app error", err);
      res.status(500).send(err.message);
    });

    await new Promise(function (resolve) {
      server = app.listen(0, "127.0.0.1", resolve);
    });

    origin = "http://127.0.0.1:" + server.address().port;
  });

  afterAll(async function () {
    await new Promise(function (resolve) {
      server.close(resolve);
    });
    await fake.stop();
  });

  beforeEach(function () {
    this.paypalConfig = Object.assign({}, config.paypal);
    config.paypal.api_base = apiBase;
    config.paypal.client_id = CREDENTIALS.clientID;
    config.paypal.secret = CREDENTIALS.secret;
    config.paypal.webhook_id = CREDENTIALS.webhookID;

    // The price list reads the legacy plans' ids from the environment
    this.plan = process.env.BLOT_PAYPAL_MONTHLY_4;
    process.env.BLOT_PAYPAL_MONTHLY_4 = PLAN;

    this.activateDelay = paypalCapture.ACTIVATE_DELAY_MS;
    paypalCapture.ACTIVATE_DELAY_MS = 0;

    // Every email is accepted and recorded
    for (const name of Object.keys(email)) {
      if (typeof email[name] === "function")
        spyOn(email, name).and.returnValue(Promise.resolve());
    }

    fake.reset();

    this.now = Date.now();
    this.id = "I-E2E-" + this.user.uid;
  });

  afterEach(function () {
    Object.assign(config.paypal, this.paypalConfig);

    if (this.plan === undefined) delete process.env.BLOT_PAYPAL_MONTHLY_4;
    else process.env.BLOT_PAYPAL_MONTHLY_4 = this.plan;

    paypalCapture.ACTIVATE_DELAY_MS = this.activateDelay;
    delete sessions[this.user.uid];
  });

  // A monthly subscription last paid at paidAt, stored on the account as
  // PayPal shows it then
  async function subscribe(context, paidAt, threshold) {
    fake.create({
      id: context.id,
      planID: PLAN,
      amount: 4,
      intervalMs: MONTH,
      lastPaymentTime: paidAt,
      paymentFailureThreshold: threshold,
    });

    await User.set(context.user.uid, { paypal: fake.lookup(context.id) });
  }

  async function send(path, uid, body) {
    return await fetch(origin + path, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json", "x-test-uid": uid || "" },
      body: JSON.stringify(body || {}),
    });
  }

  // PayPal tells Blot about the subscription
  async function webhook(eventType, id) {
    const resource = eventType.startsWith("PAYMENT.SALE.")
      ? { id: "SALE-" + Date.now(), billing_agreement_id: id }
      : { id: id };

    const res = await send("/webhook", null, {
      event_type: eventType,
      resource: resource,
    });

    expect(res.status).toBe(200);
  }

  // The customer presses the button on the overdue payment page. Resolves
  // to where they are sent and the message they see there.
  async function pay(uid) {
    const res = await send(PAGE, uid);
    const session = sessions[uid] || {};
    return {
      status: res.status,
      location: res.headers.get("location"),
      message: session.message,
    };
  }

  async function load(uid) {
    return await User.getById(uid);
  }

  function captures(id) {
    return fake.requests.filter(function (r) {
      return r.id === id && r.action === "capture";
    });
  }

  // Renewal failed three days ago; PayPal keeps the subscription ACTIVE and
  // retries, and its webhook tells Blot
  async function missedRenewal(context) {
    context.failedAt = context.now - 3 * DAY;
    await subscribe(context, context.failedAt - MONTH);
    fake.failRenewal(context.id, context.failedAt);
    await webhook("BILLING.SUBSCRIPTION.PAYMENT.FAILED", context.id);
  }

  describe("a renewal that fails", function () {
    it("is recorded and emailed once, dated from the missed payment", async function () {
      await missedRenewal(this);

      const uid = this.user.uid;
      const user = await load(uid);

      // Saved as PayPal shows it, with the failure it was asked for
      expect(user.paypal.billing_info.last_failed_payment.time).toBe(
        iso(this.failedAt)
      );
      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(user.paypal)).toBe(
        this.failedAt
      );
      expect(await client.get(key.paypalOverdueEpisode(uid, this.id))).toBe(
        String(this.failedAt)
      );

      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
      expect(email.PAYPAL_OVERDUE.calls.argsFor(0)).toEqual([
        uid,
        { sites: null, dates: deletionDates.overdue(this.failedAt) },
      ]);

      // The lookup asked PayPal for the failure, and the webhook was checked
      const lookups = fake.requests.filter(
        (r) => r.method === "GET" && r.id === this.id
      );
      expect(lookups.length).toBe(1);
      expect(lookups[0].query.fields).toBe("last_failed_payment");
      expect(fake.requests[0].path).toBe(
        "/v1/notifications/verify-webhook-signature"
      );

      // PayPal reports the same missed payment again
      await webhook("PAYMENT.SALE.DENIED", this.id);
      await webhook("BILLING.SUBSCRIPTION.PAYMENT.FAILED", this.id);

      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
    });

    it("gets one reminder a week later, dated from the same start", async function () {
      await missedRenewal(this);

      const user = await load(this.user.uid);
      const later = this.now + 8 * DAY;

      expect(await overdueReminder.send(user, this.now + DAY)).toBe(false);
      expect(await overdueReminder.send(user, later)).toBe(true);
      expect(await overdueReminder.send(user, later)).toBe(false);

      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
      expect(email.OVERDUE_REMINDER).toHaveBeenCalledTimes(1);
      expect(email.OVERDUE_REMINDER.calls.argsFor(0)[1].dates).toEqual(
        deletionDates.overdue(this.failedAt, later)
      );
    });
  });

  describe("paying from the dashboard", function () {
    it("suspends, captures and reactivates, and ends the episode", async function () {
      await missedRenewal(this);

      const uid = this.user.uid;
      const shown = await pay(uid);

      expect(shown.status).toBe(302);
      expect(shown.location).toBe("/sites");
      expect(shown.message.text).toBe("Payment received, thank you!");
      expect(shown.message.error).toBe(false);

      expect(fake.actions(this.id)).toEqual(["suspend", "capture", "activate"]);
      expect(fake.get(this.id).charges).toBe(1);
      expect(captures(this.id)[0].body).toEqual({
        note: "Outstanding balance for Blot",
        capture_type: "OUTSTANDING_BALANCE",
        amount: { value: "4.00", currency_code: "USD" },
      });

      const user = await load(uid);

      // The next renewal is the one PayPal had before the suspension
      expect(user.paypal.status).toBe("ACTIVE");
      expect(user.paypal.billing_info.next_billing_time).toBe(
        iso(this.failedAt + MONTH)
      );
      expect(user.paypal.billing_info.outstanding_balance.value).toBe("0.00");
      expect(
        subscriptionLifecycle.paypalOverdueStartedAtMs(user.paypal)
      ).toBeNull();
      expect(User.extend(user).needsToPay).toBeFalsy();

      expect(await client.exists(key.paypalOverdueEpisode(uid, this.id))).toBe(
        0
      );
      expect(
        await client.exists(key.paypalCapturedAwaitingActivation(uid, this.id))
      ).toBe(0);
      expect(await client.exists(key.paypalPaymentLock(uid))).toBe(0);

      // Nothing more goes out, a week on either
      expect(await overdueReminder.send(user, this.now + 8 * DAY)).toBe(false);
      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
      expect(email.OVERDUE_REMINDER).not.toHaveBeenCalled();
      expect(email.PAYPAL_ACTIVATION_FAILED).not.toHaveBeenCalled();

      // The page sends a paid customer away
      const res = await fetch(origin + PAGE, {
        redirect: "manual",
        headers: { "x-test-uid": uid },
      });
      expect(res.headers.get("location")).toBe("/sites");
    });

    it("shows the amount owed before paying", async function () {
      await missedRenewal(this);

      const res = await fetch(origin + PAGE, {
        headers: { "x-test-uid": this.user.uid },
      });
      const page = await res.json();

      expect(page.view).toBe("dashboard/account/pay-subscription-paypal");
      expect(page.locals.amountDue).toContain("4");
      expect(page.locals.suspended).toBe(false);
      expect(page.locals.closed).toBe(false);
    });

    it("reopens a closed account suspended past its next renewal, and the daily run then checks PayPal", async function () {
      const uid = this.user.uid;

      // PayPal suspended it at its first failure, 45 days ago, so its next
      // billing time (a month after the failure) has passed
      const failedAt = this.now - 45 * DAY;
      await subscribe(this, failedAt - MONTH, 1);
      fake.failRenewal(this.id, failedAt);
      await webhook("BILLING.SUBSCRIPTION.SUSPENDED", this.id);

      // The daily run closes the account a month after the missed payment
      spyOn(User, "getAllIds").and.returnValue(Promise.resolve([uid]));
      await lifecycleJob();

      expect((await load(uid)).isDisabled).toBe(true);
      expect(email.OVERDUE_CLOSURE).toHaveBeenCalledTimes(1);

      const shown = await pay(uid);

      expect(shown.message.text).toBe("Payment received, thank you!");
      // Already suspended by PayPal, so Blot does not suspend it
      expect(fake.actions(this.id)).toEqual(["capture", "activate"]);

      const user = await load(uid);

      expect(user.isDisabled).toBe(false);
      expect(user.paypal.status).toBe("ACTIVE");
      expect(user.paypal.billing_info.next_billing_time).toBe(
        iso(failedAt + MONTH)
      );

      // Its stored renewal date has passed, so the daily run asks PayPal
      fake.requests.length = 0;
      await lifecycleJob();

      expect(
        fake.requests.some((r) => r.method === "GET" && r.id === this.id)
      ).toBe(true);
      expect((await load(uid)).isDisabled).toBe(false);
      expect(email.OVERDUE_CLOSURE).toHaveBeenCalledTimes(1);
      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
    });
  });

  describe("paying twice", function () {
    it("charges once when the button is pressed twice at once", async function () {
      await missedRenewal(this);

      const results = await Promise.all([
        send(PAGE, this.user.uid),
        send(PAGE, this.user.uid),
      ]);

      results.forEach((res) => expect(res.status).toBe(302));
      expect(captures(this.id).length).toBe(1);
      expect(fake.get(this.id).charges).toBe(1);
      expect((await load(this.user.uid)).paypal.status).toBe("ACTIVE");
    });

    it("reuses the request id when paying again before PayPal shows the first payment", async function () {
      await missedRenewal(this);

      // PayPal accepts the capture but shows nothing of it for a while
      fake.get(this.id).captureMode = "queued";

      const first = await pay(this.user.uid);

      expect(first.location).toBe(PAGE);
      expect(first.message.text).toContain("still processing");

      const second = await pay(this.user.uid);
      expect(second.location).toBe(PAGE);

      const sent = captures(this.id);

      expect(sent.length).toBe(2);
      expect(sent[0].requestID).toBeTruthy();
      expect(sent[1].requestID).toBe(sent[0].requestID);
      expect(sent[1].replayed).toBe(true);
      expect(fake.get(this.id).charges).toBe(1);

      // PayPal finishes, and its webhook reopens nothing that was closed and
      // ends the episode
      fake.settle(this.id);
      await webhook("PAYMENT.SALE.COMPLETED", this.id);

      const user = await load(this.user.uid);

      expect(
        subscriptionLifecycle.paypalOverdueStartedAtMs(user.paypal)
      ).toBeNull();
      expect(fake.get(this.id).outstanding).toBe(0);
    });
  });

  describe("a capture PayPal declines", function () {
    it("puts an ACTIVE subscription back, tells the customer, and takes a new request id next time", async function () {
      await missedRenewal(this);

      const uid = this.user.uid;
      fake.get(this.id).declineCaptures = "INSTRUMENT_DECLINED";

      const shown = await pay(uid);

      expect(shown.location).toBe(PAGE);
      expect(shown.message.error).toBe(true);
      expect(shown.message.text).toContain("PayPal could not take the payment");

      // Suspended to capture, then put back so PayPal carries on retrying
      expect(fake.actions(this.id)).toEqual(["suspend", "capture", "activate"]);
      expect(fake.get(this.id).status).toBe("ACTIVE");
      expect(fake.get(this.id).charges).toBe(0);

      const user = await load(uid);

      expect(subscriptionLifecycle.paypalOverdueStartedAtMs(user.paypal)).toBe(
        this.failedAt
      );
      expect(await client.get(key.paypalOverdueEpisode(uid, this.id))).toBe(
        String(this.failedAt)
      );
      expect(
        await client.exists(key.paypalCapturedAwaitingActivation(uid, this.id))
      ).toBe(0);
      expect(email.PAYPAL_ACTIVATION_FAILED).not.toHaveBeenCalled();

      // The customer fixes their payment method and tries again
      fake.get(this.id).declineCaptures = null;

      expect((await pay(uid)).message.text).toBe(
        "Payment received, thank you!"
      );

      const sent = captures(this.id);
      expect(sent.length).toBe(2);
      expect(sent[1].requestID).not.toBe(sent[0].requestID);
      expect(fake.get(this.id).charges).toBe(1);
    });

    it("leaves a subscription PayPal suspended as it was", async function () {
      const failedAt = this.now - 10 * DAY;
      await subscribe(this, failedAt - MONTH, 1);
      fake.failRenewal(this.id, failedAt);
      await webhook("BILLING.SUBSCRIPTION.SUSPENDED", this.id);

      fake.get(this.id).declineCaptures = "INSTRUMENT_DECLINED";

      const shown = await pay(this.user.uid);

      expect(shown.message.error).toBe(true);
      expect(fake.actions(this.id)).toEqual(["capture"]);
      expect(fake.get(this.id).status).toBe("SUSPENDED");
      expect((await load(this.user.uid)).isDisabled).toBeFalsy();
    });
  });

  describe("a subscription PayPal won't reactivate after the capture", function () {
    it("retries, then emails the admin and keeps the payment on record", async function () {
      await missedRenewal(this);

      const uid = this.user.uid;
      fake.get(this.id).failActivate = paypalCapture.ACTIVATE_TRIES;

      spyOn(console, "error");

      const shown = await pay(uid);

      expect(shown.message.error).toBe(true);
      expect(shown.message.text).toContain("PayPal took your payment");

      expect(fake.actions(this.id)).toEqual([
        "suspend",
        "capture",
        "activate",
        "activate",
        "activate",
      ]);
      expect(fake.get(this.id).status).toBe("SUSPENDED");
      expect(fake.get(this.id).charges).toBe(1);

      expect(email.PAYPAL_ACTIVATION_FAILED).toHaveBeenCalledTimes(1);
      expect(email.PAYPAL_ACTIVATION_FAILED.calls.argsFor(0)).toEqual([
        uid,
        {
          subscriptionID: this.id,
          captured: true,
        },
      ]);
      expect(
        await client.exists(key.paypalCapturedAwaitingActivation(uid, this.id))
      ).toBe(1);

      // Suspended with nothing owed looks suspended by hand, but the account
      // stays open and is not removed
      const user = await load(uid);

      expect(user.paypal.status).toBe("SUSPENDED");
      expect(user.isDisabled).toBeFalsy();
      expect(await providerCheck(user, { reason: "cancelled" })).toContain(
        "waiting to be reactivated"
      );

      // Once PayPal shows it ACTIVE again, the marker goes
      fake.get(this.id).status = "ACTIVE";
      await webhook("BILLING.SUBSCRIPTION.ACTIVATED", this.id);

      expect(
        await client.exists(key.paypalCapturedAwaitingActivation(uid, this.id))
      ).toBe(0);
    });

    it("succeeds on a later try without telling the admin", async function () {
      await missedRenewal(this);

      fake.get(this.id).failActivate = paypalCapture.ACTIVATE_TRIES - 1;
      spyOn(console, "error");

      const shown = await pay(this.user.uid);

      expect(shown.message.text).toBe("Payment received, thank you!");
      expect(
        fake.actions(this.id).filter((action) => action === "activate").length
      ).toBe(paypalCapture.ACTIVATE_TRIES);
      expect(email.PAYPAL_ACTIVATION_FAILED).not.toHaveBeenCalled();
      expect((await load(this.user.uid)).paypal.status).toBe("ACTIVE");
    });
  });

  describe("removal", function () {
    // Missed a payment 65 days ago, and the next one 35 days ago: PayPal's
    // latest failure alone would put the start 50 days back
    async function longOverdue(context) {
      context.failedAt = context.now - 65 * DAY;
      await subscribe(context, context.failedAt - MONTH);
      fake.failRenewal(context.id, context.failedAt);
      await webhook("BILLING.SUBSCRIPTION.PAYMENT.FAILED", context.id);

      fake.failRenewal(context.id, context.now - 35 * DAY);
      await webhook("BILLING.SUBSCRIPTION.PAYMENT.FAILED", context.id);

      await User.disable(await load(context.user.uid));
      spyOn(deletionWarning, "holdReason").and.returnValue(
        Promise.resolve(null)
      );
    }

    it("goes ahead from the first missed payment Blot stored", async function () {
      await longOverdue(this);

      const uid = this.user.uid;

      expect(email.PAYPAL_OVERDUE).toHaveBeenCalledTimes(1);
      expect(
        subscriptionLifecycle.paypalOverdueStartedAtMs(fake.lookup(this.id))
      ).toBe(this.now - 50 * DAY);

      fake.requests.length = 0;

      const confirmed = await removal.confirmRemoval(uid);

      expect(confirmed.keep).toBeUndefined();
      expect(confirmed.description).toContain(iso(this.failedAt));

      // providerCheck read PayPal's own view
      expect(
        fake.requests.some(
          (r) =>
            r.method === "GET" &&
            r.id === this.id &&
            r.query.fields === "last_failed_payment"
        )
      ).toBe(true);

      // Without the stored start PayPal's dates alone are too recent
      await client.del(key.paypalOverdueEpisode(uid, this.id));

      expect(
        await providerCheck(await load(uid), {
          reason: "overdue",
          provider: "paypal",
        })
      ).toContain("only since " + iso(this.now - 50 * DAY));
    });

    it("keeps a customer who paid since the stored start", async function () {
      await longOverdue(this);

      // They paid 60 days ago, though Blot missed the webhook, and a later
      // renewal has only just failed
      fake.pay(this.id, this.now - 60 * DAY);
      fake.failRenewal(this.id, this.now - 5 * DAY);

      const confirmed = await removal.confirmRemoval(this.user.uid);

      expect(confirmed.user).toBeUndefined();
      expect(confirmed.keep).toContain(
        "behind on payments only since " + iso(this.now - 20 * DAY)
      );
    });
  });
});
