// The subscription routes that change what a Stripe customer pays: the
// billing interval, restarting a cancelled subscription, starting a new one
// after Stripe ended it, and creating one for an account set up by hand.
// Stripe is a fake client (helper/stripe's _set), and the card steps that
// cardPayment's own specs cover are spies.
const Express = require("express");
const Subscription = require("../subscription");
const User = require("../../../models/user");
const email = require("../../../helper/email");
const stripe = require("../../../helper/stripe");
const prettyPrice = require("../../../helper/prettyPrice");
const cardPayment = require("../util/cardPayment");

const DAY = 24 * 60 * 60;

describe("dashboard subscription billing", function () {
  let server, origin, spec;

  beforeAll(function (done) {
    const app = Express();

    app.use(Express.urlencoded({ extended: false }));

    app.use(function (req, res, next) {
      req.user = User.extend(JSON.parse(JSON.stringify(spec.user)));
      req.session = {};
      res.message = function (url, message) {
        res.json({
          url: url,
          message: message instanceof Error ? message.message : message,
        });
      };
      res.render = function (view, locals) {
        res.json({ view: view, locals: locals || {} });
      };
      next();
    });

    app.use("/account/subscription", Subscription);

    app.use(function (err, req, res, next) {
      res.status(500).json({ error: err.message });
    });

    server = app.listen(0, function () {
      origin = "http://localhost:" + server.address().port;
      done();
    });
  });

  afterAll(function (done) {
    server.close(done);
  });

  beforeEach(function () {
    // The spec the app's middleware reads the user from
    spec = this;
    const suite = this;

    this.request = async function (path, body) {
      const options = { redirect: "manual" };

      if (body) {
        options.method = "POST";
        options.headers = {
          "content-type": "application/x-www-form-urlencoded",
        };
        options.body = new URLSearchParams(body).toString();
      }

      const response = await fetch(
        origin + "/account/subscription" + path,
        options
      );

      if (response.status >= 300 && response.status < 400)
        return {
          status: response.status,
          location: response.headers.get("location"),
        };

      return Object.assign({ status: response.status }, await response.json());
    };

    this.saved = [];
    spyOn(User, "set").and.callFake(async (uid, updates) => {
      suite.saved.push(updates);
    });
    spyOn(User, "enable").and.callFake(async (user, updates) => {
      suite.saved.push(Object.assign({ enabled: true }, updates));
    });

    spyOn(email, "BILLING_INTERVAL");
    spyOn(email, "RESTART");
    spyOn(email, "CREATED_BLOG");
    spyOn(console, "warn");

    this.stripe = {
      subscriptions: {
        retrieve: jasmine
          .createSpy("subscriptions.retrieve")
          .and.callFake(async () =>
            JSON.parse(JSON.stringify(suite.user.subscription))
          ),
        update: jasmine
          .createSpy("subscriptions.update")
          .and.callFake(async (id, params) =>
            Object.assign({}, suite.user.subscription, {
              id: id,
              updated: params,
            })
          ),
      },
      prices: {
        list: jasmine
          .createSpy("prices.list")
          .and.callFake(async ({ lookup_keys }) => ({
            data: [
              { id: "price_" + lookup_keys[0], lookup_key: lookup_keys[0] },
            ],
          })),
      },
    };

    // Forgets Price ids other specs' fakes left cached
    stripe._reset();
    stripe._set({ client: this.stripe });
  });

  afterEach(function () {
    stripe._reset();
  });

  function now() {
    return Math.floor(Date.now() / 1000);
  }

  // A customer paying monthly in pounds through the current multi-currency
  // Price, for two sites, halfway through the month
  function poundsMonthly() {
    return {
      uid: "user_billing",
      email: "billing@example.com",
      blogs: ["blog_a", "blog_b"],
      paypal: {},
      subscription: {
        id: "sub_gbp",
        customer: "cus_gbp",
        status: "active",
        currency: "gbp",
        quantity: 2,
        cancel_at_period_end: false,
        current_period_start: now() - 15 * DAY,
        current_period_end: now() + 15 * DAY,
        // Copied from the item when stored (helper/stripe's toStored)
        plan: {
          id: "price_blot_monthly",
          amount: 600,
          currency: "usd",
          interval: "month",
        },
        items: {
          data: [
            {
              id: "si_gbp",
              quantity: 2,
              price: {
                id: "price_blot_monthly",
                lookup_key: "blot_monthly",
                currency: "usd",
                unit_amount: 600,
                recurring: { interval: "month" },
                currency_options: { gbp: { unit_amount: 500 } },
              },
            },
          ],
        },
      },
    };
  }

  // A customer on Stripe's legacy $6 monthly Plan, which has no items
  function legacyMonthly() {
    return {
      uid: "user_legacy",
      email: "legacy@example.com",
      blogs: ["blog_a"],
      paypal: {},
      subscription: {
        id: "sub_usd",
        customer: "cus_usd",
        status: "active",
        currency: "usd",
        quantity: 1,
        cancel_at_period_end: false,
        current_period_start: now() - 15 * DAY,
        current_period_end: now() + 15 * DAY,
        plan: {
          id: "monthly_6",
          amount: 600,
          currency: "usd",
          interval: "month",
        },
      },
    };
  }

  describe("switching to yearly billing", function () {
    it("moves the item to the yearly Price in the same currency, with proration", async function () {
      this.user = poundsMonthly();

      const result = await this.request("/billing-interval", { go: "1" });

      expect(result.status).toBe(200);
      expect(result.message).toBe("You are now billed once a year");
      expect(this.stripe.subscriptions.update).toHaveBeenCalledTimes(1);
      expect(this.stripe.subscriptions.update).toHaveBeenCalledWith("sub_gbp", {
        items: [{ id: "si_gbp", price: "price_blot_yearly", quantity: 2 }],
        cancel_at_period_end: false,
        proration_behavior: "create_prorations",
        expand: ["items.data.price.currency_options"],
      });

      // The subscription Stripe returned is what is stored
      const stored = this.saved[this.saved.length - 1].subscription;
      expect(stored.updated.items[0].price).toBe("price_blot_yearly");
      expect(email.BILLING_INTERVAL).toHaveBeenCalledWith("user_billing");
    });

    it("moves a legacy Plan to its legacy counterpart without looking up Prices", async function () {
      this.user = legacyMonthly();

      const result = await this.request("/billing-interval", { go: "1" });

      expect(result.message).toBe("You are now billed once a year");
      expect(this.stripe.subscriptions.update).toHaveBeenCalledWith("sub_usd", {
        plan: "yearly_72",
        quantity: 1,
        cancel_at_period_end: false,
        proration_behavior: "create_prorations",
        expand: ["items.data.price.currency_options"],
      });
    });

    it("quotes the new price and the prorated charge in the subscription's currency", async function () {
      this.user = poundsMonthly();

      const result = await this.request("/billing-interval");

      expect(result.view).toBe("dashboard/account/billing-interval");
      expect(result.locals.monthly).toBe(true);

      // Twelve months of £5 for two sites, less the unused half month
      expect(result.locals.new_amount).toBe(prettyPrice(6000 * 2, "gbp"));
      // A second or so of the period has gone by the time it is quoted, so
      // the amount is a hair over £115 and shown with its pence
      expect(result.locals.proration).toMatch(/^£115(\.\d\d)?$/);
      expect(result.locals.new_amount).not.toContain("$");
      expect(this.stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it("saves nothing and emails nobody when Stripe refuses the change", async function () {
      this.user = poundsMonthly();
      this.stripe.subscriptions.update.and.callFake(async () => {
        throw new Error("Your card was declined");
      });

      const result = await this.request("/billing-interval", { go: "1" });

      expect(result.status).toBe(500);
      // Only the copy read from Stripe before the change is stored
      expect(this.saved.length).toBe(1);
      expect(this.saved[0].subscription.updated).toBeUndefined();
      expect(email.BILLING_INTERVAL).not.toHaveBeenCalled();
    });

    it("sends a cancelled subscription to restart instead", async function () {
      this.user = poundsMonthly();
      this.user.subscription.cancel_at_period_end = true;

      const result = await this.request("/billing-interval", { go: "1" });

      expect(result.status).toBe(302);
      expect(result.location).toBe("/account/restart");
      expect(this.stripe.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe("restarting a subscription set to cancel", function () {
    beforeEach(function () {
      this.user = poundsMonthly();
      this.user.subscription.cancel_at_period_end = true;
    });

    it("turns off the cancellation and stores the result", async function () {
      const result = await this.request("/restart", { go: "1" });

      expect(result.message).toBe("Restarted your subscription");
      expect(this.stripe.subscriptions.update).toHaveBeenCalledTimes(1);
      expect(this.stripe.subscriptions.update).toHaveBeenCalledWith("sub_gbp", {
        cancel_at_period_end: false,
        expand: ["items.data.price.currency_options"],
      });

      const stored = this.saved[this.saved.length - 1].subscription;
      expect(stored.updated.cancel_at_period_end).toBe(false);
      expect(email.RESTART).toHaveBeenCalledWith("user_billing");
    });

    it("sends a subscription Stripe has ended to the page that starts a new one", async function () {
      this.user.subscription.status = "canceled";
      // Stripe answers for an ended subscription as if it were missing
      this.stripe.subscriptions.retrieve.and.callFake(async () => {
        const err = new Error("No such subscription");
        err.code = "resource_missing";
        throw err;
      });

      const result = await this.request("/restart", { go: "1" });

      expect(result.status).toBe(302);
      expect(result.location).toBe("/account/subscription/restart/pay");
      expect(this.stripe.subscriptions.update).not.toHaveBeenCalled();
      expect(email.RESTART).not.toHaveBeenCalled();
    });

    it("leaves a subscription that is still paying alone", async function () {
      this.user.subscription.cancel_at_period_end = false;

      const result = await this.request("/restart", { go: "1" });

      expect(result.status).toBe(302);
      expect(result.location).toBe("/account/subscription");
      expect(this.stripe.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe("starting again after Stripe ended the subscription", function () {
    beforeEach(function () {
      this.user = poundsMonthly();
      this.user.isDisabled = true;
      this.user.subscription.status = "canceled";
      this.user.subscription.quantity = 3;

      spyOn(cardPayment, "attachAsDefault").and.returnValue(Promise.resolve());
      this.start = spyOn(cardPayment, "startSubscription").and.callFake(
        async () => ({ id: "sub_new", status: "active", currency: "gbp" })
      );
    });

    it("charges the old price, currency and number of sites, and reopens the account", async function () {
      const result = await this.request("/restart/pay", {
        paymentMethod: "pm_card",
      });

      expect(result.message).toBe("Restarted your subscription");
      expect(cardPayment.attachAsDefault).toHaveBeenCalledWith(
        "cus_gbp",
        "pm_card"
      );

      const options = this.start.calls.argsFor(0)[2];
      expect(options).toEqual(
        jasmine.objectContaining({
          flow: "restart",
          customer: "cus_gbp",
          plan: "price_blot_monthly",
          currency: "gbp",
          quantity: 3,
          paymentMethod: "pm_card",
        })
      );

      expect(User.enable).toHaveBeenCalledTimes(1);
      expect(this.saved[0].subscription.id).toBe("sub_new");
      expect(email.RESTART).toHaveBeenCalledWith("user_billing");
    });

    it("keeps the account closed until the bank confirms the payment", async function () {
      this.start.and.callFake(async (req, res) => {
        res.render("confirm-payment");
        return null;
      });

      const result = await this.request("/restart/pay", {
        paymentMethod: "pm_card",
      });

      expect(result.view).toBe("confirm-payment");
      expect(User.enable).not.toHaveBeenCalled();
      expect(this.saved).toEqual([]);
      expect(email.RESTART).not.toHaveBeenCalled();
    });

    it("refuses a form without a card, charging nothing", async function () {
      const result = await this.request("/restart/pay", { paymentMethod: "" });

      expect(result.status).toBe(500);
      expect(this.start).not.toHaveBeenCalled();
      expect(User.enable).not.toHaveBeenCalled();
    });
  });

  describe("creating a subscription for an account set up by hand", function () {
    beforeEach(function () {
      this.user = {
        uid: "user_manual",
        email: "manual@example.com",
        blogs: ["blog_a", "blog_b", "blog_c"],
        paypal: {},
        subscription: {},
      };

      spyOn(cardPayment, "createCustomer").and.returnValue(
        Promise.resolve({ id: "cus_new" })
      );
      this.start = spyOn(cardPayment, "startSubscription").and.returnValue(
        Promise.resolve({ id: "sub_new", status: "active", currency: "usd" })
      );
    });

    it("charges the monthly USD price for every site", async function () {
      const result = await this.request("/create", {
        paymentMethod: "pm_card",
      });

      expect(result.message).toBe("You created a subscription");
      expect(cardPayment.createCustomer).toHaveBeenCalledWith(
        "manual@example.com",
        "pm_card"
      );

      const options = this.start.calls.argsFor(0)[2];
      expect(options).toEqual(
        jasmine.objectContaining({
          flow: "create",
          customer: "cus_new",
          newCustomer: true,
          plan: "price_blot_monthly",
          currency: "usd",
          quantity: 3,
        })
      );
      expect(this.saved[0].subscription.id).toBe("sub_new");
    });

    it("won't start a second subscription for a customer who has one", async function () {
      this.user = poundsMonthly();

      const result = await this.request("/create", {
        paymentMethod: "pm_card",
      });

      expect(result.status).toBe(302);
      expect(this.start).not.toHaveBeenCalled();
      expect(cardPayment.createCustomer).not.toHaveBeenCalled();
    });
  });
});
