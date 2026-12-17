const CreateSite = require("../create-site");
const User = require("../../../models/user");
const stripe = require("../../../helper/stripe");

// A step of the create-site POST, by its function's name
function postStep(name) {
  for (const layer of CreateSite.stack) {
    if (!layer.route) continue;
    const step = layer.route.stack.find(
      (step) => step.method === "post" && step.name === name
    );
    if (step) return step.handle;
  }
}

function getStep(name) {
  for (const layer of CreateSite.stack) {
    if (!layer.route) continue;
    const step = layer.route.stack.find(
      (step) => step.method === "get" && step.name === name
    );
    if (step) return step.handle;
  }
}

// Runs the step that changes the Stripe subscription. Resolves once it
// has finished, whether it called next or rendered the confirm page.
async function run(user, extra) {
  const req = Object.assign(
    {
      user,
      body: { title: "My site", quote: "q" },
      session: {},
      originalUrl: "/sites/account/create-site",
    },
    extra
  );
  const res = { render: jasmine.createSpy("res.render") };
  const outcome = { req, res, called: false };

  await postStep("updateSubscription")(req, res, (err) => {
    outcome.called = true;
    outcome.err = err;
  });

  return outcome;
}

const EXPAND = ["items.data.price.currency_options"];

describe("create site subscription change", function () {
  beforeEach(function () {
    // Stripe applies a raise at once when it is paid, or holds it as a
    // pending update until its invoice is
    this.update = jasmine
      .createSpy("subscriptions.update")
      .and.callFake(async (id, params) => ({
        id,
        customer: "cus_1",
        status: "active",
        quantity: params.quantity,
        pending_update: null,
        latest_invoice: "in_1",
      }));
    this.invoice = { id: "in_1", customer: "cus_1", status: "paid" };
    this.intent = {
      id: "pi_1",
      object: "payment_intent",
      client_secret: "pi_1_secret",
      customer: "cus_1",
      status: "succeeded",
    };
    this.live = {
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      quantity: 2,
      pending_update: null,
    };
    this.client = {
      subscriptions: {
        update: this.update,
        retrieve: jasmine
          .createSpy("subscriptions.retrieve")
          .and.callFake(async () => this.live),
      },
      invoices: {
        retrieve: jasmine
          .createSpy("invoices.retrieve")
          .and.callFake(async () =>
            Object.assign({}, this.invoice, {
              payments: {
                data: [
                  {
                    is_default: true,
                    payment: {
                      type: "payment_intent",
                      payment_intent: this.intent,
                    },
                  },
                ],
              },
            })
          ),
        voidInvoice: jasmine
          .createSpy("invoices.voidInvoice")
          .and.returnValue(Promise.resolve({ status: "void" })),
      },
      paymentIntents: {
        retrieve: jasmine
          .createSpy("paymentIntents.retrieve")
          .and.callFake(async () => this.intent),
      },
    };
    stripe._set({ client: this.client });
    spyOn(User, "set").and.returnValue(Promise.resolve());
  });

  afterEach(function () {
    stripe._set({ client: null });
  });

  const user = (subscription, blogs) => ({
    uid: "uid",
    blogs,
    paypal: {},
    subscription: Object.assign(
      { id: "sub_1", customer: "cus_1", status: "active", quantity: 1 },
      subscription
    ),
  });

  // The bank wants 3D Secure: Stripe holds the raise until it's paid
  function needsAuthentication(spec) {
    spec.update.and.callFake(async (id, params) => ({
      id,
      customer: "cus_1",
      status: "active",
      quantity: 1,
      pending_update: { subscription_items: [{ quantity: params.quantity }] },
      latest_invoice: "in_1",
    }));
    spec.invoice.status = "open";
    spec.intent.status = "requires_action";
  }

  it("charges for an added site now, prorated, before raising the quantity", async function () {
    const { err, called, req } = await run(user({}, ["blog_1"]));

    expect(called).toBe(true);
    expect(err).toBeUndefined();
    expect(this.update).toHaveBeenCalledTimes(1);
    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 2,
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
      expand: EXPAND,
    });
    expect(User.set).toHaveBeenCalledWith("uid", {
      subscription: jasmine.objectContaining({ id: "sub_1", quantity: 2 }),
    });
    expect(req.siteChangedBill).toBe(true);
  });

  it("charges monthly subscriptions the same way", async function () {
    await run(
      user({ plan: { interval: "month", amount: 600 } }, ["blog_1", "blog_2"])
    );

    expect(this.update).toHaveBeenCalledWith(
      "sub_1",
      jasmine.objectContaining({
        quantity: 3,
        proration_behavior: "always_invoice",
      })
    );
  });

  it("changes the subscription's item when Blot knows its id", async function () {
    await run(user({ items: { data: [{ id: "si_1" }] } }, ["blog_1"]));

    expect(this.update).toHaveBeenCalledWith("sub_1", {
      items: [{ id: "si_1", quantity: 2 }],
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
      expand: EXPAND,
    });
  });

  it("raises a cancelling subscription, then restarts it", async function () {
    const { err } = await run(user({ cancel_at_period_end: true }, ["blog_1"]));

    expect(err).toBeUndefined();
    expect(this.update.calls.argsFor(0)[1].proration_behavior).toBe(
      "always_invoice"
    );
    expect(this.update.calls.argsFor(1)).toEqual([
      "sub_1",
      {
        quantity: 2,
        cancel_at_period_end: false,
        proration_behavior: "none",
        expand: EXPAND,
      },
    ]);
  });

  it("restarts it even for the first site, which costs nothing more", async function () {
    await run(user({ cancel_at_period_end: true }, []));

    expect(this.update).toHaveBeenCalledTimes(1);
    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 1,
      cancel_at_period_end: false,
      proration_behavior: "none",
      expand: EXPAND,
    });
  });

  it("leaves the first site of a subscription that isn't cancelling alone", async function () {
    const { called, req } = await run(user({}, []));

    expect(called).toBe(true);
    expect(this.update).not.toHaveBeenCalled();
    expect(req.siteChangedBill).toBeUndefined();
  });

  it("charges nothing for a site the subscription already pays for", async function () {
    const { called } = await run(user({ quantity: 3 }, ["blog_1", "blog_2"]));

    expect(called).toBe(true);
    expect(this.update).not.toHaveBeenCalled();
  });

  it("asks for 3D Secure when the bank wants it, keeping the form", async function () {
    needsAuthentication(this);

    const { req, res, called } = await run(user({}, ["blog_1"]));

    expect(called).toBe(false);
    expect(User.set).not.toHaveBeenCalled();
    expect(res.render).toHaveBeenCalledWith(
      "dashboard/account/confirm-payment",
      jasmine.objectContaining({
        intentId: "pi_1",
        action: "/sites/account/create-site",
      })
    );
    expect(req.session.pendingQuantity).toEqual(
      jasmine.objectContaining({
        flow: "create-site",
        invoice: "in_1",
        quantity: 2,
        keep: { title: "My site", quote: "q" },
      })
    );
    expect(this.client.invoices.voidInvoice).not.toHaveBeenCalled();
  });

  it("finishes once 3D Secure succeeds and the invoice is paid", async function () {
    const session = {
      pendingQuantity: {
        flow: "create-site",
        customer: "cus_1",
        subscription: "sub_1",
        quantity: 2,
        invoice: "in_1",
        keep: {},
      },
    };

    const { err, called } = await run(user({}, ["blog_1"]), {
      session,
      body: { intent: "pi_1", title: "My site" },
    });

    expect(called).toBe(true);
    expect(err).toBeUndefined();
    expect(this.update).not.toHaveBeenCalled();
    expect(User.set).toHaveBeenCalledWith("uid", {
      subscription: jasmine.objectContaining({ quantity: 2 }),
    });
    expect(session.pendingQuantity).toBeUndefined();
  });

  it("creates no site when the raise's invoice isn't paid, whatever payment comes back", async function () {
    this.invoice.status = "open";
    const session = {
      pendingQuantity: {
        flow: "create-site",
        customer: "cus_1",
        subscription: "sub_1",
        quantity: 2,
        invoice: "in_1",
        keep: {},
      },
    };

    const { err } = await run(user({}, ["blog_1"]), {
      session,
      body: { intent: "pi_other" },
    });

    expect(err).toEqual(jasmine.any(Error));
    expect(User.set).not.toHaveBeenCalled();
  });

  it("won't finish with another customer's payment", async function () {
    this.intent.customer = "cus_other";
    const session = {
      pendingQuantity: {
        flow: "create-site",
        customer: "cus_1",
        subscription: "sub_1",
        quantity: 2,
        invoice: "in_1",
        keep: {},
      },
    };

    const { err } = await run(user({}, ["blog_1"]), {
      session,
      body: { intent: "pi_1" },
    });

    expect(err).toEqual(jasmine.any(Error));
    expect(User.set).not.toHaveBeenCalled();
  });

  it("voids the invoice and creates no site when the card is declined", async function () {
    needsAuthentication(this);
    this.intent.status = "requires_payment_method";
    this.intent.last_payment_error = {
      type: "card_error",
      message: "Your card was declined.",
    };

    const { err, req } = await run(user({}, ["blog_1"]));

    expect(err.message).toBe("Your card was declined.");
    expect(this.client.invoices.voidInvoice).toHaveBeenCalledWith("in_1");
    expect(User.set).not.toHaveBeenCalled();
    expect(req.session.pendingQuantity).toBeUndefined();
  });

  it("voids the invoice when 3D Secure fails", async function () {
    this.invoice.status = "open";
    this.intent.status = "requires_payment_method";
    const session = {
      pendingQuantity: {
        flow: "create-site",
        customer: "cus_1",
        subscription: "sub_1",
        quantity: 2,
        invoice: "in_1",
        keep: {},
      },
    };

    const { err } = await run(user({}, ["blog_1"]), {
      session,
      body: { intent: "pi_1" },
    });

    expect(err).toEqual(jasmine.any(Error));
    expect(this.client.invoices.voidInvoice).toHaveBeenCalledWith("in_1");
    expect(session.pendingQuantity).toBeUndefined();
  });

  it("voids the invoice of a raise the session abandoned before charging again", async function () {
    this.invoice.status = "open";
    const session = {
      pendingQuantity: {
        flow: "create-site",
        customer: "cus_1",
        subscription: "sub_1",
        quantity: 2,
        invoice: "in_old",
        keep: {},
      },
    };

    await run(user({}, ["blog_1"]), { session });

    expect(this.client.invoices.voidInvoice).toHaveBeenCalledWith("in_old");
    expect(this.update).toHaveBeenCalledTimes(1);
  });
});

describe("create site after 3D Secure", function () {
  it("restores the form the payment was for", function () {
    const req = {
      body: { _csrf: "token", intent: "pi_1" },
      session: {
        pendingQuantity: {
          flow: "create-site",
          keep: { title: "My site", quote: "q", timeZone: "UTC" },
        },
      },
    };
    const next = jasmine.createSpy("next");

    postStep("restoreForm")(req, {}, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.body).toEqual({
      title: "My site",
      quote: "q",
      timeZone: "UTC",
      intent: "pi_1",
    });
  });

  it("says the payment took too long when the session has lost it", function () {
    const req = { body: { intent: "pi_1" }, session: {} };
    const next = jasmine.createSpy("next");

    postStep("restoreForm")(req, {}, next);

    expect(next).toHaveBeenCalledWith(jasmine.any(Error));
  });

  it("leaves a form without a payment alone", function () {
    const body = { title: "My site" };
    const req = { body, session: {} };

    postStep("restoreForm")(req, {}, () => {});

    expect(req.body).toBe(body);
  });
});

// "Use this template" before signing up (dashboard/sign-up/index.js) keeps
// the template in the session until the first site is created with it
describe("create site with the template chosen before signing up", function () {
  const Blog = require("../../../models/blog");
  const Email = require("../../../helper/email");
  const sandboxFetch = require("../../../sandbox/fetch");

  // The step of the create-site POST that creates the site
  function saveBlog() {
    for (const layer of CreateSite.stack) {
      if (!layer.route) continue;
      const step = layer.route.stack.find(
        (step) => step.method === "post" && step.name === "saveBlog"
      );
      if (step) return step.handle;
    }
  }

  function run(blogs, session) {
    const req = {
      user: { uid: "uid", blogs },
      body: { title: "My site", timeZone: "UTC" },
      session,
    };
    return new Promise((resolve) => {
      saveBlog()(req, {}, (err) => resolve({ err, req }));
    });
  }

  beforeEach(function () {
    this.create = spyOn(Blog, "create").and.callFake(async (uid, info) =>
      Object.assign({ id: "blog_new", handle: info.handle }, info)
    );
    spyOn(Blog, "extend").and.callFake((blog) =>
      Object.assign({ url: "https://example.com" }, blog)
    );
    spyOn(Email, "CREATED_BLOG");
    spyOn(sandboxFetch, "one").and.returnValue(Promise.resolve());
  });

  it("installs it on the first site and forgets it", async function () {
    const session = {
      signupTemplate: { slug: "portfolio", name: "Portfolio" },
    };
    const { err } = await run([], session);

    expect(err).toBeUndefined();
    expect(this.create).toHaveBeenCalledWith(
      "uid",
      jasmine.objectContaining({ title: "My site", template: "SITE:portfolio" })
    );
    expect(session.signupTemplate).toBeUndefined();
  });

  it("leaves a later site on the default template", async function () {
    const session = {
      signupTemplate: { slug: "portfolio", name: "Portfolio" },
    };
    const { err } = await run(["blog_1"], session);

    expect(err).toBeUndefined();
    expect(this.create.calls.mostRecent().args[1].template).toBeUndefined();
    expect(session.signupTemplate).toEqual({
      slug: "portfolio",
      name: "Portfolio",
    });
  });

  it("uses the default template when none was chosen", async function () {
    const { err } = await run([], {});

    expect(err).toBeUndefined();
    expect(this.create.calls.mostRecent().args[1].template).toBeUndefined();
  });

  it("installs a later site's template from the form", async function () {
    const Template = require("../../../models/template");
    spyOn(Template, "getMetadata").and.returnValue(
      Promise.resolve({ name: "Notebook" })
    );
    const req = {
      user: { uid: "uid", blogs: ["blog_1"] },
      body: { title: "My site", timeZone: "UTC", template: "notebook" },
      session: {},
    };
    const err = await new Promise((resolve) => saveBlog()(req, {}, resolve));

    expect(err).toBeUndefined();
    expect(Template.getMetadata).toHaveBeenCalledWith("SITE:notebook");
    expect(this.create.calls.mostRecent().args[1].template).toBe(
      "SITE:notebook"
    );
  });

  it("alerts the maintainer to a new account's first site", async function () {
    const req = {
      user: { uid: "uid", blogs: [], created: Date.now() - 60 * 1000 },
      body: { title: "My site", timeZone: "UTC" },
      session: {},
    };
    await new Promise((resolve) => saveBlog()(req, {}, resolve));

    expect(Email.CREATED_BLOG).toHaveBeenCalledWith("uid");
  });

  it("alerts the maintainer to a site that changed the bill", async function () {
    const req = {
      user: { uid: "uid", blogs: ["blog_1"], created: Date.UTC(2022, 11, 26) },
      body: { title: "My site", timeZone: "UTC" },
      session: {},
      siteChangedBill: true,
    };
    await new Promise((resolve) => saveBlog()(req, {}, resolve));

    expect(Email.CREATED_BLOG).toHaveBeenCalledWith("uid");
  });

  it("alerts the maintainer to a site just paid for on PayPal", async function () {
    const session = { paypalSeatPaid: true };
    const req = {
      user: { uid: "uid", blogs: ["blog_1"], created: Date.UTC(2022, 11, 26) },
      body: { title: "My site", timeZone: "UTC" },
      session,
    };
    await new Promise((resolve) => saveBlog()(req, {}, resolve));

    expect(Email.CREATED_BLOG).toHaveBeenCalledWith("uid");
    expect(session.paypalSeatPaid).toBeUndefined();
  });

  it("sends no alert for an old account's site that changed nothing", async function () {
    const req = {
      user: {
        uid: "uid",
        blogs: [],
        subscription: { created: Date.UTC(2022, 11, 26) / 1000 },
      },
      body: { title: "My site", timeZone: "UTC" },
      session: {},
    };
    const err = await new Promise((resolve) => saveBlog()(req, {}, resolve));

    expect(err).toBeUndefined();
    expect(this.create).toHaveBeenCalled();
    expect(Email.CREATED_BLOG).not.toHaveBeenCalled();
  });

  it("ignores a form's template that isn't one of Blot's", async function () {
    const Template = require("../../../models/template");
    const missing = Object.assign(new Error("No template"), { code: "ENOENT" });
    spyOn(Template, "getMetadata").and.returnValue(Promise.reject(missing));
    const req = {
      user: { uid: "uid", blogs: ["blog_1"] },
      body: { title: "My site", timeZone: "UTC", template: "nope" },
      session: {},
    };
    const err = await new Promise((resolve) => saveBlog()(req, {}, resolve));

    expect(err).toBeUndefined();
    expect(this.create.calls.mostRecent().args[1].template).toBeUndefined();
  });
});

describe("create site states the bill before creating", function () {
  const agreed = postStep("requireAgreedCost");

  // A monthly subscription to the $6 Price, for quantity sites
  const user = (quantity, blogs, extra) => ({
    blogs: Array.from({ length: blogs }, (_, i) => "blog_" + i),
    paypal: {},
    pretty: { expiry: "January 1, 2027" },
    subscription: Object.assign(
      {
        id: "sub_1",
        customer: "cus_1",
        status: "active",
        currency: "usd",
        quantity,
        plan: {
          id: "price_monthly",
          object: "price",
          lookup_key: "blot_monthly",
          currency: "usd",
          unit_amount: 600,
          recurring: { interval: "month" },
        },
      },
      extra
    ),
  });

  function post(user, body) {
    const req = { user, body, baseUrl: "/sites/account/create-site" };
    const res = {
      redirect: jasmine.createSpy("redirect"),
      message: jasmine.createSpy("message"),
    };
    const next = jasmine.createSpy("next");
    agreed(req, res, next);
    return { res, next };
  }

  function quoteFor(user) {
    const res = { locals: {} };
    getStep("describeCost")({ user }, res, () => {});
    return res.locals.cost;
  }

  it("states the bill going from one site's price to two", function () {
    const cost = quoteFor(user(1, 1));
    expect(cost.change).toBe(true);
    expect(cost.current).toBe("$6");
    expect(cost.total).toBe("$12");
    expect(cost.sites).toBe(2);
  });

  it("creates the site when the form posts the quote it showed", function () {
    const customer = user(1, 1);
    const { next } = post(customer, { quote: quoteFor(customer).quote });
    expect(next).toHaveBeenCalled();
  });

  it("sends the customer back when the bill changed since the page", function () {
    const before = quoteFor(user(1, 1)).quote;
    const { next, res } = post(user(1, 2), { quote: before });
    expect(next).not.toHaveBeenCalled();
    expect(res.message).toHaveBeenCalled();
  });

  it("shows the page first to a form that showed no bill", function () {
    const { next, res } = post(user(1, 1), {});
    expect(next).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith("/sites/account/create-site");
  });

  it("keeps an import and title when it shows the page first", function () {
    const { res } = post(user(1, 1), {
      from_import: "0123456789abcdef0123456789abcdef",
      title: "Restored",
    });
    const url = res.redirect.calls.argsFor(0)[0];
    expect(url).toContain("import=0123456789abcdef0123456789abcdef");
    expect(url).toContain("title=Restored");
  });

  it("charges today for every site the subscription starts paying for", function () {
    const now = Math.floor(Date.now() / 1000);
    const customer = user(1, 3, {
      current_period_start: now - 15 * 86400,
      current_period_end: now + 15 * 86400,
    });
    const cost = quoteFor(customer);
    // Three more sites paid for, half a month each: $9 of $6 a site
    expect(cost.today).toBe("$9");
  });

  it("needs no quote for a site the subscription already pays for", function () {
    const customer = user(2, 1);
    expect(quoteFor(customer).covered).toBe(true);
    expect(post(customer, {}).next).toHaveBeenCalled();
  });

  it("needs the quote to restart a cancelled subscription", function () {
    const customer = user(2, 1, { cancel_at_period_end: true });
    expect(post(customer, {}).next).not.toHaveBeenCalled();
    expect(
      post(customer, { quote: quoteFor(customer).quote }).next
    ).toHaveBeenCalled();
  });
});
