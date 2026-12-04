const CreateSite = require("dashboard/account/create-site");
const User = require("models/user");
const stripe = require("helper/stripe");

// The step of the create-site POST that changes the Stripe subscription
function updateSubscription() {
  for (const layer of CreateSite.stack) {
    if (!layer.route) continue;
    const step = layer.route.stack.find(
      (step) => step.method === "post" && step.name === "updateSubscription"
    );
    if (step) return step.handle;
  }
}

function run(user) {
  return new Promise((resolve) => {
    updateSubscription()({ user }, {}, resolve);
  });
}

describe("create site subscription change", function () {
  beforeEach(function () {
    this.update = jasmine
      .createSpy("subscriptions.update")
      .and.callFake(async (id) => ({ id, status: "active" }));
    stripe._set({ client: { subscriptions: { update: this.update } } });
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

  it("restarts a subscription set to cancel", async function () {
    const err = await run(user({ cancel_at_period_end: true }, ["blog_1"]));

    expect(err).toBeUndefined();
    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 2,
      cancel_at_period_end: false,
      proration_behavior: "none",
      expand: ["items.data.price.currency_options"],
    });
  });

  it("restarts it even for the first site, which costs nothing more", async function () {
    await run(user({ cancel_at_period_end: true }, []));

    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 1,
      cancel_at_period_end: false,
      proration_behavior: "none",
      expand: ["items.data.price.currency_options"],
    });
  });

  it("only changes the quantity of a subscription that isn't cancelling", async function () {
    await run(user({ cancel_at_period_end: false }, ["blog_1"]));

    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 2,
      proration_behavior: "none",
      expand: ["items.data.price.currency_options"],
    });
  });

  it("leaves the first site of a subscription that isn't cancelling alone", async function () {
    await run(user({}, []));

    expect(this.update).not.toHaveBeenCalled();
  });
});

// "Use this template" before signing up (dashboard/sign-up/index.js) keeps
// the template in the session until the first site is created with it
describe("create site with the template chosen before signing up", function () {
  const Blog = require("models/blog");
  const Email = require("helper/email");
  const sandboxFetch = require("sandbox/fetch");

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
});
