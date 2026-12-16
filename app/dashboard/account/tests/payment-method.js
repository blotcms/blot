// The payment methods page's actions: adding a card, choosing the default
// and removing one. Stripe is a fake client (helper/stripe's _set); the
// account is a real one, since the card list is cached on it.
const Express = require("express");
const PaymentMethod = require("../payment-method");
const User = require("../../../models/user");
const email = require("../../../helper/email");
const stripe = require("../../../helper/stripe");

const BASE = "/account/subscription/payment-method";

describe("dashboard payment methods", function () {
  global.test.user();

  let server, origin, spec;

  beforeAll(function (done) {
    const app = Express();

    app.use(Express.urlencoded({ extended: false }));

    app.use(function (req, res, next) {
      req.user = User.extend(JSON.parse(JSON.stringify(spec.account)));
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

    app.use(BASE, PaymentMethod);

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
    spec = this;
    const test = this;

    // A customer paying in pounds for two sites, with two cards on file
    this.account = Object.assign({}, this.user, {
      blogs: ["blog_a", "blog_b"],
      paypal: {},
      subscription: {
        id: "sub_gbp",
        customer: "cus_gbp",
        status: "active",
        currency: "gbp",
        quantity: 2,
        items: {
          data: [
            {
              id: "si_gbp",
              price: { id: "price_blot_monthly", currency: "usd" },
            },
          ],
        },
      },
    });

    this.cards = ["pm_default", "pm_other"];
    this.defaultCard = "pm_default";

    this.post = async function (path, body) {
      const response = await fetch(origin + BASE + path, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body || {}).toString(),
      });
      return Object.assign({ status: response.status }, await response.json());
    };

    const spy = (name, fake) =>
      jasmine.createSpy(name).and.callFake(fake || (async () => ({})));

    this.stripe = {
      customers: {
        retrieve: spy("customers.retrieve", async (id) => ({
          id: id,
          invoice_settings: { default_payment_method: test.defaultCard },
        })),
        listSources: spy("customers.listSources", async () => ({ data: [] })),
        update: spy("customers.update"),
        create: spy("customers.create", async () => ({ id: "cus_new" })),
        deleteSource: spy("customers.deleteSource"),
      },
      subscriptions: {
        retrieve: spy("subscriptions.retrieve", async (id) => ({
          id: id,
          customer: "cus_gbp",
          status: "active",
        })),
        update: spy("subscriptions.update", async (id, params) => ({
          id: id,
          status: "active",
          customer: "cus_new",
          quantity: params.items ? params.items[0].quantity : params.quantity,
        })),
        create: spy("subscriptions.create", async () => ({
          id: "sub_recreated",
          status: "active",
          items: { data: [{ id: "si_recreated" }] },
        })),
      },
      paymentMethods: {
        list: spy("paymentMethods.list", async () => ({
          data: test.cards.map((id) => ({
            id: id,
            card: {
              brand: "visa",
              last4: "4242",
              exp_month: 1,
              exp_year: 2099,
            },
          })),
        })),
        detach: spy("paymentMethods.detach"),
      },
      setupIntents: {
        create: spy("setupIntents.create", async (params) => {
          test.cards.push(params.payment_method);
          return { id: "seti_1", status: "succeeded" };
        }),
      },
    };

    stripe._set({ client: this.stripe });

    spyOn(email, "UPDATE_BILLING");
    spyOn(console, "error");
  });

  afterEach(function () {
    stripe._set({ client: null });
  });

  describe("removing a card", function () {
    it("detaches a card that isn't the default", async function () {
      const result = await this.post("/pm_other/remove");

      expect(result.message).toBe("Removed your payment method");
      expect(this.stripe.paymentMethods.detach).toHaveBeenCalledWith(
        "pm_other"
      );
    });

    it("won't touch a card that isn't the customer's", async function () {
      const result = await this.post("/pm_stranger/remove");

      expect(result.message).toBe("Payment method not found");
      expect(result.url).toBe(BASE);
      expect(this.stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(this.stripe.customers.deleteSource).not.toHaveBeenCalled();
    });

    it("won't remove the default card", async function () {
      const result = await this.post("/pm_default/remove");

      expect(result.message).toContain("can't be removed");
      expect(this.stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it("won't remove the only card, which would leave renewals nothing to charge", async function () {
      this.cards = ["pm_default"];

      const result = await this.post("/pm_default/remove");

      expect(result.message).toContain("only payment method");
      expect(this.stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });
  });

  describe("choosing the default card", function () {
    it("sets it on the customer and on the subscription, which outranks the customer", async function () {
      const result = await this.post("/pm_other/default");

      expect(result.message).toBe("Updated your default payment method");
      expect(this.stripe.customers.update).toHaveBeenCalledWith("cus_gbp", {
        invoice_settings: { default_payment_method: "pm_other" },
      });
      expect(this.stripe.subscriptions.update).toHaveBeenCalledWith("sub_gbp", {
        default_payment_method: "pm_other",
      });
    });

    it("won't make another customer's card the default", async function () {
      const result = await this.post("/pm_stranger/default");

      expect(result.message).toBe("Payment method not found");
      expect(this.stripe.customers.update).not.toHaveBeenCalled();
      expect(this.stripe.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe("adding a card", function () {
    it("saves it for renewals off-session, keeping the existing default", async function () {
      const result = await this.post("/", { paymentMethod: "pm_new" });

      expect(result.message).toBe("Your payment method was added");
      expect(this.stripe.setupIntents.create).toHaveBeenCalledWith(
        jasmine.objectContaining({
          customer: "cus_gbp",
          payment_method: "pm_new",
          usage: "off_session",
          confirm: true,
        })
      );
      expect(this.stripe.customers.update).not.toHaveBeenCalled();
      expect(email.UPDATE_BILLING).toHaveBeenCalledTimes(1);

      // The card list cached on the account includes it
      const stored = await User.getById(this.user.uid);
      expect(stored.paymentMethods.map((pm) => pm.id)).toContain("pm_new");
    });

    it("makes it the default when the customer has none", async function () {
      this.cards = [];
      this.defaultCard = null;

      await this.post("/", { paymentMethod: "pm_new" });

      expect(this.stripe.customers.update).toHaveBeenCalledWith("cus_gbp", {
        invoice_settings: { default_payment_method: "pm_new" },
      });
      expect(this.stripe.subscriptions.update).toHaveBeenCalledWith("sub_gbp", {
        default_payment_method: "pm_new",
      });
    });

    it("refuses a form without a card", async function () {
      const result = await this.post("/", { paymentMethod: "tok_visa" });

      expect(result.url).toBe(BASE + "/add");
      expect(this.stripe.setupIntents.create).not.toHaveBeenCalled();
      expect(email.UPDATE_BILLING).not.toHaveBeenCalled();
    });

    describe("when Stripe no longer has the customer", function () {
      beforeEach(function () {
        this.stripe.setupIntents.create.and.callFake(async () => {
          const err = new Error("No such customer: 'cus_gbp'");
          err.code = "resource_missing";
          err.param = "customer";
          throw err;
        });
      });

      it("starts a new customer and subscription in the same price and currency, charging nothing now", async function () {
        spyOn(User, "set").and.callThrough();

        const result = await this.post("/", { paymentMethod: "pm_new" });

        expect(result.message).toBe("Your payment method was added");
        expect(this.stripe.customers.create).toHaveBeenCalledWith(
          jasmine.objectContaining({
            payment_method: "pm_new",
            invoice_settings: { default_payment_method: "pm_new" },
          })
        );

        // At no sites, so the first invoice is for nothing...
        expect(this.stripe.subscriptions.create).toHaveBeenCalledWith({
          customer: "cus_new",
          items: [{ price: "price_blot_monthly", quantity: 0 }],
          default_payment_method: "pm_new",
          billing_mode: { type: "classic" },
          currency: "gbp",
        });

        // ...then raised to the sites they have, without proration
        expect(this.stripe.subscriptions.update).toHaveBeenCalledWith(
          "sub_recreated",
          {
            items: [{ id: "si_recreated", quantity: 2 }],
            proration_behavior: "none",
            expand: ["items.data.price.currency_options"],
          }
        );

        expect(User.set).toHaveBeenCalledWith(this.user.uid, {
          subscription: jasmine.objectContaining({ id: "sub_recreated" }),
        });
      });

      it("starts nothing new on any other error", async function () {
        this.stripe.setupIntents.create.and.callFake(async () => {
          throw new Error("socket hang up");
        });

        const result = await this.post("/", { paymentMethod: "pm_new" });

        expect(result.url).toBe(BASE + "/add");
        expect(result.message).toBe("socket hang up");
        expect(this.stripe.customers.create).not.toHaveBeenCalled();
        expect(this.stripe.subscriptions.create).not.toHaveBeenCalled();
      });
    });
  });

  it("changes nothing at Stripe for a PayPal customer", async function () {
    this.account.paypal = { id: "I-TEST", status: "ACTIVE" };
    this.account.subscription = {};

    const result = await this.post("/pm_other/remove");

    expect(result.message).toBe("Manage your payment method on PayPal");
    expect(this.stripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(this.stripe.customers.retrieve).not.toHaveBeenCalled();
  });
});
