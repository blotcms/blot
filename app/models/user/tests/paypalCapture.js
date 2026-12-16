// The overdue payment page takes a PayPal customer's outstanding balance:
// once, however often it is asked, and without leaving a paid subscription
// looking suspended by hand
describe("PayPal capture", function () {
  const paypalCapture = require("../paypalCapture");
  const paypalOverdue = require("../paypalOverdue");
  const providerCheck = require("../providerCheck");
  const subscriptionLifecycle = require("../subscriptionLifecycle");
  const key = require("../key");
  const client = require("../../client");
  const paypalAPI = require("../../../helper/paypal");
  const email = require("../../../helper/email");
  const config = require("../../../config");

  const DAY = 24 * 60 * 60 * 1000;
  const MONTH = subscriptionLifecycle.ONE_MONTH_MS;
  const YEAR = 365 * DAY;
  const uid = "user_paypal_capture_test";
  const ID = "I-PAY";
  const now = Date.now();

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  // ACTIVE, three days into PayPal's retries of a missed payment
  function behind() {
    return {
      id: ID,
      status: "ACTIVE",
      billing_info: {
        last_failed_payment: { time: iso(now - 3 * DAY) },
        failed_payments_count: 1,
        outstanding_balance: { value: "9.00", currency_code: "USD" },
      },
    };
  }

  const user = { uid: uid, paypal: { id: ID } };

  async function clearKeys() {
    const startedAt = now - 3 * DAY;
    await client.del([
      key.paypalPaymentLock(uid),
      key.paypalCaptureAttempt(uid, ID, startedAt),
      key.paypalCapturedAwaitingActivation(uid, ID),
      key.paypalOverdueEpisode(uid, ID),
    ]);
  }

  beforeEach(async function () {
    const state = (this.state = {
      live: behind(),
      transactions: [],
      capture: async () => ({ status: 202, body: null }),
      activate: async () => ({ status: 204, body: null }),
      calls: [],
    });

    await clearKeys();

    this.delay = paypalCapture.ACTIVATE_DELAY_MS;
    paypalCapture.ACTIVATE_DELAY_MS = 0;

    spyOn(console, "error");
    spyOn(email, "PAYPAL_ACTIVATION_FAILED").and.returnValue(Promise.resolve());

    spyOn(paypalAPI, "request").and.callFake(
      async function (method, path, body, headers) {
        const action = path.split("/")[5] || "";
        state.calls.push({ method, action, body, headers });

        if (method === "GET" && action.startsWith("transactions"))
          return {
            status: 200,
            body: { transactions: state.transactions },
          };

        if (method === "GET")
          return { status: 200, body: JSON.parse(JSON.stringify(state.live)) };

        if (action === "suspend") {
          state.live.status = "SUSPENDED";
          return { status: 204, body: null };
        }

        if (action === "capture") return await state.capture(headers);

        if (action === "activate") {
          const result = await state.activate();
          if (result.status < 300) state.live.status = "ACTIVE";
          return result;
        }

        throw new Error("Unexpected PayPal call " + method + " " + path);
      }
    );
  });

  afterEach(async function () {
    paypalCapture.ACTIVATE_DELAY_MS = this.delay;
    await clearKeys();
  });

  function actions(state) {
    return state.calls
      .filter((call) => call.method === "POST")
      .map((call) => call.action);
  }

  function captureIDs(state) {
    return state.calls
      .filter((call) => call.action === "capture")
      .map((call) => call.headers["PayPal-Request-Id"]);
  }

  it("suspends, captures with a request id and reactivates", async function () {
    const result = await paypalCapture.pay(user, now);

    expect(result.outcome).toBe("paid");
    expect(actions(this.state)).toEqual(["suspend", "capture", "activate"]);
    expect(captureIDs(this.state)[0]).toContain(ID);
    expect(await client.exists(key.paypalPaymentLock(uid))).toBe(0);
  });

  it("refuses a second payment while one is in progress", async function () {
    await client.set(key.paypalPaymentLock(uid), "1", { EX: 60 });

    const result = await paypalCapture.pay(user, now);

    expect(result.outcome).toBe("busy");
    expect(paypalAPI.request).not.toHaveBeenCalled();
  });

  it("refuses to capture while PayPal shows a payment pending", async function () {
    this.state.transactions = [{ id: "T-1", status: "PENDING" }];

    const result = await paypalCapture.pay(user, now);

    expect(result.outcome).toBe("pending");
    expect(actions(this.state)).toEqual([]);
  });

  it("reuses the request id after a timeout, and moves on once PayPal says no", async function () {
    this.state.capture = async function () {
      throw new Error("The operation was aborted");
    };

    expect((await paypalCapture.pay(user, now)).outcome).toBe("unconfirmed");
    expect((await paypalCapture.pay(user, now)).outcome).toBe("unconfirmed");

    this.state.capture = async () => ({
      status: 422,
      body: { name: "UNPROCESSABLE_ENTITY" },
    });

    expect((await paypalCapture.pay(user, now)).outcome).toBe("declined");

    this.state.capture = async () => ({ status: 202, body: null });

    expect((await paypalCapture.pay(user, now)).outcome).toBe("paid");

    const ids = captureIDs(this.state);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[1]).toBe(ids[2]);
    expect(ids[3]).not.toBe(ids[2]);
  });

  it("keys the request id on the missed payment as first stored", async function () {
    await paypalOverdue.episodeStart(
      uid,
      { subscriptionID: ID, startedAt: now - 8 * DAY },
      true
    );

    await paypalCapture.pay(user, now);

    expect(captureIDs(this.state)[0]).toContain(String(now - 8 * DAY));

    await client.del(key.paypalCaptureAttempt(uid, ID, now - 8 * DAY));
  });

  it("treats a subscription PayPal reactivated by itself as paid", async function () {
    const state = this.state;
    state.activate = async function () {
      state.live.status = "ACTIVE";
      return { status: 422, body: { name: "SUBSCRIPTION_STATUS_INVALID" } };
    };

    expect((await paypalCapture.pay(user, now)).outcome).toBe("paid");
    expect(email.PAYPAL_ACTIVATION_FAILED).not.toHaveBeenCalled();
  });

  it("marks a paid subscription PayPal won't reactivate, and tells the admin", async function () {
    this.state.activate = async () => ({ status: 500, body: null });

    const result = await paypalCapture.pay(user, now);

    expect(result.outcome).toBe("stuck");
    expect(
      actions(this.state).filter((action) => action === "activate").length
    ).toBe(paypalCapture.ACTIVATE_TRIES);
    expect(await paypalCapture.awaitingActivation(uid, ID)).toBe(true);
    expect(email.PAYPAL_ACTIVATION_FAILED).toHaveBeenCalledTimes(1);
    expect(email.PAYPAL_ACTIVATION_FAILED.calls.argsFor(0)[1].captured).toBe(
      true
    );

    await paypalCapture.activated(uid, ID);
    expect(await paypalCapture.awaitingActivation(uid, ID)).toBe(false);
  });

  describe("before removal", function () {
    let originalFetch, paypalConfig, live;

    beforeEach(function () {
      originalFetch = global.fetch;
      paypalConfig = Object.assign({}, config.paypal);
      config.paypal.api_base = "https://api.sandbox.paypal.com";
      global.fetch = jasmine.createSpy("fetch").and.callFake(async () => ({
        ok: true,
        status: 200,
        json: async () => live,
      }));
    });

    afterEach(function () {
      global.fetch = originalFetch;
      Object.assign(config.paypal, paypalConfig);
    });

    function suspendedSince(ms) {
      return {
        id: ID,
        status: "SUSPENDED",
        billing_info: {
          last_failed_payment: { time: iso(ms) },
          failed_payments_count: 3,
          outstanding_balance: { value: "9.00", currency_code: "USD" },
        },
      };
    }

    const overdue = { reason: "overdue", provider: "paypal" };

    it("lets an account go once PayPal shows the payment missed two months ago", async function () {
      live = suspendedSince(now - 2 * MONTH - DAY);

      expect(await providerCheck(user, overdue, now)).toBeNull();
    });

    it("keeps an account PayPal shows behind only recently", async function () {
      live = suspendedSince(now - 5 * DAY);

      expect(await providerCheck(user, overdue, now)).toContain(
        "behind on payments only since"
      );
    });

    it("keeps a paid account PayPal would not reactivate", async function () {
      live = {
        id: ID,
        status: "SUSPENDED",
        billing_info: { last_payment: { time: iso(now - 2 * YEAR) } },
      };

      expect(
        await providerCheck(user, { reason: "cancelled" }, now)
      ).toBeNull();

      await client.set(key.paypalCapturedAwaitingActivation(uid, ID), "1");

      expect(await providerCheck(user, { reason: "cancelled" }, now)).toContain(
        "waiting to be reactivated"
      );
    });

    it("ignores the old Stripe record of a customer overdue on PayPal", async function () {
      live = suspendedSince(now - 2 * MONTH - DAY);

      const ended = Math.floor((now - 3 * 365 * DAY) / 1000);
      providerCheck._setStripe({
        subscriptions: {
          list: () => ({
            autoPagingEach: async (fn) =>
              [
                {
                  id: "sub_old",
                  status: "canceled",
                  ended_at: ended,
                  current_period_end: ended,
                },
              ].forEach(fn),
          }),
        },
      });

      try {
        const customer = Object.assign({}, user, {
          subscription: { id: "sub_old", customer: "cus_old" },
        });

        expect(await providerCheck(customer, overdue, now)).toBeNull();
      } finally {
        providerCheck._setStripe(null);
      }
    });
  });
});
