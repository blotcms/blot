var Express = require("express");
var CreateBlog = new Express.Router();
var Blog = require("models/blog");
var _ = require("lodash");
var prettyPrice = require("helper/prettyPrice");
var plans = require("models/plans");
var config = require("config");
// The SSL-cert warmup below fetches the new blog's URL, which is a user-set
// custom domain when one is configured; fetch it in the sandbox.
var sandboxFetch = require("sandbox/fetch");
var stripe = require("helper/stripe");
var User = require("models/user");
var Email = require("helper/email");
var BAD_CHARGE = "Could not charge your card.";
var ERR = "Could not change your subscription.";
var updatePayPalSubscription =
  require("dashboard/webhooks/paypal_webhook").updateSubscription;

const randomChars = require("./util/randomChars");
const handleFromTitle = require("./util/handleFromTitle");
const validateTitle = require("models/blog/validate/title");
const checkStripeSubscription = require("./util/stripeSubscription");
const signupSteps = require("dashboard/sign-up/steps");

const RESTART_PAY = "/sites/account/subscription/restart/pay";
const ENDED =
  "Your subscription has ended. Start it again to create a new site.";

CreateBlog.use(function (req, res, next) {
  res.locals.breadcrumbs.forEach(function (link) {
    if (link.label === "Account") {
      link.label = "Sites";
      link.url = "/sites";
    }
  });
  // Creating a site belongs to Sites, not Account, in the sidebar
  res.locals.selected = {
    ...res.locals.selected,
    sites: "is-active",
    account: "",
  };
  res.locals.ariaCurrent = { sites: "page", account: "", support: "" };
  next();
});

CreateBlog.route("/paypal").get(async (req, res, next) => {
  try {
    // fetch the latest subscription from PayPal
    if (!req.user.paypal.id) return next();

    await updatePayPalSubscription(req.user.paypal.id);
    res.redirect("/sites/account/create-site");
  } catch (err) {
    next(err);
  }
});

CreateBlog.route("/inform-paypal")

  .all(validateSubscription)

  .all(function (req, res, next) {
    // Only allow users who have blogs for all they've paid
    // to see the pay page!
    if (
      req.user.subscription.quantity <= req.user.blogs.length ||
      parseInt(req.user.paypal.quantity) <= req.user.blogs.length
    ) {
      return next();
    }

    res.redirect(req.baseUrl);
  })

  .all(calculateFee)

  .get(function (req, res) {
    res.locals.breadcrumbs = res.locals.breadcrumbs.slice(0, -1);
    res.locals.breadcrumbs[res.locals.breadcrumbs.length - 1] = {
      label: "Create site",
      last: true,
    };

    res.render("dashboard/account/create-site-paypal", {
      title: "Create a site",
      not_paid: true,
      breadcrumb: "Create site",
      paypal_client_id: config.paypal.client_id,
      // PayPal's script must load in the currency of the plan it revises
      paypal_currency: (
        (plans.fromPaypal(req.user.paypal.plan_id) || {}).currency || "usd"
      ).toUpperCase(),
      new_quantity: req.user.blogs.length + 1,
    });
  })

  .post(requireTitle, requirePaidPayPalSeat, saveBlog, async (req, res) => {
    if (await restoreImport(req)) {
      return res.redirect("/sites/" + req.blog.handle + "/import/blot/restore");
    }

    res.message("/sites/" + req.blog.handle, "Created site");
  });

CreateBlog.route("/")

  .get(function (req, res) {
    const first_site = req.user.blogs.length === 0;
    const signupTemplate =
      first_site && req.session && req.session.signupTemplate;

    // The first site is sign-up's last step, so it looks like the others:
    // the public header with its close button, no sidebar or footer, and
    // the form in the white card under the steps (css/authenticate.css)
    if (first_site) {
      res.locals.breadcrumbs = [];
      res.locals.selected = {};
      res.locals.authenticatePage = true;
      res.locals.bodyClass =
        "authenticate-page sign-up-page" +
        (signupTemplate ? " has-sign-up-template" : "");
      res.locals.signupSteps = signupSteps(2);
    }

    res.render("dashboard/account/create-site", {
      title: "Create site",
      first_site,
      signupTemplate,
    });
  })

  // Before anything is billed: a title the new site can't have would
  // otherwise fail only after the subscription was raised or the card charged
  .post(requireTitle)

  .post(rememberImport)

  .post(validateSubscription)

  // Before asking for consent or billing anything, make sure Stripe still
  // has the subscription the account says it has
  .post(confirmSubscription)

  .post(function (req, res, next) {
    // For institutional accounts, we need to allow them to create
    // at least one blog.
    if (_.isEmpty(req.user.subscription) && req.user.blogs.length === 0) {
      return next();
    }

    // If the user pays for more blogs than they have
    // associated with their account, don't charge
    // them anything. This usually happens when they
    // delete their last blog.
    if (
      req.user.subscription &&
      req.user.subscription.quantity !== null &&
      req.user.subscription.quantity !== undefined &&
      req.user.subscription.quantity > req.user.blogs.length
    ) {
      return next();
    }

    if (req.user.paypal && req.user.paypal.quantity > req.user.blogs.length) {
      return next();
    }

    if (req.body.consent === "true") {
      return next();
    } else {
      if (req.user.paypal && req.user.paypal.status) {
        res.redirect(req.baseUrl + "/inform-paypal");
      } else {
        res.redirect(req.baseUrl);
      }
    }
  })

  // As a matter of policy, we do not prorate the cost of an extra site when it
  // is created; the additional cost is reflected at the next renewal.
  .post(chargeForRemaining, updateSubscription, saveBlog, async (req, res) => {
    // A site created from an export starts its restore and shows it
    if (await restoreImport(req)) {
      return res.redirect("/sites/" + req.blog.handle + "/import/blot/restore");
    }

    // For the first site, we immediately redirect to the client
    // setup page so they can sync their folder
    if (req.user.blogs.length === 0) {
      res.redirect("/sites/" + req.blog.handle + "/sync");
    } else {
      res.message("/sites/" + req.blog.handle, "Created site");
    }
  });

// "Create a new site from this export" (dashboard/site/import/blot.js) posts
// here with the import's ID. It is kept in the session, so a PayPal customer
// sent to add a site to their subscription first still gets the restore.
//
// A site created without one forgets any earlier import, and one remembered
// is only used for an hour, so an abandoned attempt never restores into a
// site created later.
const IMPORT_AFTER_CREATE_MS = 60 * 60 * 1000;

function rememberImport(req, res, next) {
  const imports = require("export/imports");

  if (imports.validID(req.body.from_import)) {
    req.session.importAfterCreate = {
      id: req.body.from_import,
      at: Date.now(),
    };
  } else {
    delete req.session.importAfterCreate;
  }

  next();
}

// Starts the restore of the remembered import into the site just created.
// Resolves to whether it did. A failure is logged, and the site is still
// created: the person can restore it from the site's Import page.
async function restoreImport(req) {
  const remembered = req.session && req.session.importAfterCreate;

  if (!remembered) return false;

  delete req.session.importAfterCreate;

  if (!(Date.now() - remembered.at < IMPORT_AFTER_CREATE_MS)) return false;

  const id = remembered.id;

  try {
    const record = await require("export/imports").get(req.user.uid, id);

    if (!record || record.state !== "ready") return false;

    await require("export/restore/job").start(req.blog.id, {
      importID: record.id,
      objectKey: record.key,
      uid: req.user.uid,
    });

    return true;
  } catch (err) {
    console.error("Failed to start the restore of a new site", err);
    return false;
  }
}

function calculateFee(req, res, next) {
  // We dont need to do this for free users
  if (canSkip(req.user)) return next();

  // Skip for PayPal users
  if (!req.user.subscription.status) return next();

  // This happens when the latest subscription is not available from
  // Stripe. Basically the end date for the subscription is in the
  // past and the calculations below produce a negative amount to
  if (end * 1000 < Date.now()) {
    return next(new Error("Your subscription is out of date"));
  }

  var subscription = req.user.subscription;
  var end = subscription.current_period_end;
  var start = subscription.current_period_start;

  // The price of a site in the subscription's own currency, from the price
  // list or the Price. Its plan's amount is the USD one on a multi-currency
  // Price, so it is never read directly.
  var plan = plans.fromSubscription(subscription);

  if (!plan) return next(new Error("Could not read your subscription's price"));

  var currency = plan.currency;
  var individual = plan.amount;

  var remaining = end * 1000 - Date.now();
  var length = (end - start) * 1000;

  var ratioToGo = remaining / length;

  var now = Math.round(ratioToGo * individual);
  var later = individual * subscription.quantity + individual;

  // This is used by the charge function so if you change it, also
  // change the charge function
  req.amount_due_now = now;
  req.amount_due_currency = currency;

  res.locals.monthly = plan.interval === "month";
  res.locals.interval = plan.interval;
  res.locals.price = prettyPrice(individual, currency);
  res.locals.now = prettyPrice(now, currency);
  res.locals.later = prettyPrice(later, currency);
  res.locals.individual = prettyPrice(individual, currency);
  res.locals.first_blog =
    req.user.blogs.length === 0 && req.user.subscription.quantity === 1;

  next();
}

function validateSubscription(req, res, next) {
  if (canSkip(req.user)) return next();

  if (req.user.paypal && req.user.paypal.status === "ACTIVE") {
    return next();
  }

  if (req.user.subscription && req.user.subscription.status === "active") {
    return next();
  }

  res.message(
    "/sites/account/subscription/create",
    new Error("You need an active subscription to create a new blog")
  );
}

// A subscription stored as active can be gone from Stripe, when its
// cancellation webhook was missed. Then the subscription and charge steps
// would fail with Stripe's own error, so check first: carry on with another
// active subscription if the customer has one, otherwise send them to start
// it again. The stored state is left alone (only the webhooks and the nightly
// subscription job change it), so no site goes offline because of this.
async function confirmSubscription(req, res, next) {
  if (canSkip(req.user) || !req.user.subscription.status) return next();

  let result;

  try {
    result = await checkStripeSubscription(req.user);
  } catch (err) {
    return next(err);
  }

  if (result.state === "missing") {
    return res.message(RESTART_PAY, new Error(ENDED));
  }

  if (result.state === "replaced") {
    try {
      await User.set(req.user.uid, { subscription: result.subscription });
    } catch (err) {
      return next(err);
    }
    req.user.subscription = result.subscription;
  }

  next();
}

function getUserById(uid) {
  return User.getById(uid);
}

// The /inform-paypal page is shown precisely when the user has NOT yet paid
// for the seat they're trying to create. Its POST used to call saveBlog with
// no further check, so a PayPal user could create unlimited sites for free by
// POSTing here directly (bypassing the PayPal "revise" step). Before creating
// the site, refetch the live subscription from PayPal and require the paid
// quantity to actually exceed the current blog count - the same entitlement
// the main create-site route enforces. If they still haven't paid, send them
// back to the pay page instead of creating the site.
async function requirePaidPayPalSeat(req, res, next) {
  // The blog count is stable for the duration of this request.
  var blogCount = req.user.blogs.length;

  try {
    if (req.user.paypal && req.user.paypal.id) {
      // updatePayPalSubscription refetches from PayPal and persists it.
      await updatePayPalSubscription(req.user.paypal.id);
      // Reload so we read the freshly-persisted quantity, not the stale one.
      var fresh = await getUserById(req.user.uid);
      if (fresh && fresh.paypal) req.user.paypal = fresh.paypal;
    }
  } catch (err) {
    return next(err);
  }

  var paidQuantity = req.user.paypal
    ? parseInt(req.user.paypal.quantity, 10)
    : 0;

  if (paidQuantity > blogCount) return next();

  res.redirect(req.baseUrl + "/inform-paypal");
}

// The same checks Blog.create makes on a title: present, and under 70
// characters once trimmed. "Untitled" (no_title) needs none.
async function requireTitle(req, res, next) {
  if (req.body.no_title) return next();

  const title = typeof req.body.title === "string" ? req.body.title : "";

  if (!title.trim()) return next(new Error("Please enter a title"));

  try {
    await validateTitle(req.user.uid, title);
  } catch (err) {
    return next(err);
  }

  next();
}

async function saveBlog(req, res, next) {
  var title, handle;

  if (req.body.no_title) {
    title = "Untitled";
    handle = "untitled" + randomChars(5);
  } else if (!req.body.title) {
    return next(new Error("Please enter a title"));
  } else {
    title = req.body.title;
    handle = handleFromTitle(title);
  }

  var newBlog = {
    title: title,
    handle: handle,
    timeZone: req.body.timeZone,
  };

  // The template picked before signing up ("Use this template", sign-up/
  // index.js) is installed on the first site as it's created
  var chosen =
    req.user.blogs.length === 0 && req.session && req.session.signupTemplate;
  if (chosen) newBlog.template = "SITE:" + chosen.slug;

  var blog;

  // Blog.create rejects with an object of errors keyed by field when
  // validation fails, so err.handle is the handle's Error
  for (;;) {
    try {
      blog = await Blog.create(req.user.uid, newBlog);
      break;
    } catch (err) {
      if (
        err &&
        err.handle &&
        err.handle.message === "That username was already in use."
      ) {
        // Handles are at most 70 characters (models/blog/validate/handle.js)
        newBlog.handle = newBlog.handle.slice(0, 65) + randomChars(5);
        continue;
      }

      if (err && err.handle) {
        return next(err.handle);
      }

      return next(err);
    }
  }

  // Begin SSL cert fetching process
  // in the background
  sandboxFetch
    .one(
      {
        url: Blog.extend(blog).url,
        kind: "text",
        maxBytes: 1024,
        truncate: true,
        anyStatus: true,
      },
      { label: "create-site" }
    )
    .then(function () {})
    .catch(function () {});

  if (chosen) delete req.session.signupTemplate;

  Email.CREATED_BLOG(req.user.uid);

  req.blog = blog;

  next();
}

function canSkip(user) {
  return (
    !user.subscription.status && !user.paypal.status && user.blogs.length === 0
  );
}

async function updateSubscription(req, res, next) {
  // We dont need to do this for free users
  if (canSkip(req.user)) {
    return next();
  }

  // skip for PayPal users
  if (!req.user.subscription.status) return next();

  // Adding a site restarts a subscription set to cancel at the end of its
  // period: the customer has chosen to keep using Blot. Deleting a site
  // leaves the cancellation alone (helper/decreaseSubscription).
  const restart = !!req.user.subscription.cancel_at_period_end;

  // This is their first blog, so don't charge the user twice
  if (
    req.user.blogs.length === 0 &&
    req.user.subscription.quantity === 1 &&
    !restart
  ) {
    return next();
  }

  try {
    const subscription = await stripe
      .client()
      .subscriptions.update(req.user.subscription.id, {
        ...stripe.itemChange(req.user.subscription, {
          quantity: req.user.blogs.length + 1,
        }),
        ...(restart ? { cancel_at_period_end: false } : {}),
        proration_behavior: "none",
      });

    if (!subscription) return next(new Error(ERR));

    await User.set(req.user.uid, { subscription: subscription });
  } catch (err) {
    return next(err);
  }

  next();
}

async function chargeForRemaining(req, res, next) {
  // We dont need to do this for free users
  if (!req.user.subscription.status) {
    return next();
  }

  /// We don't need to do this for users with monthly billing
  if (req.user.subscription.plan.interval === "month") return next();

  // This is their first blog, so don't charge the user twice
  if (req.user.blogs.length === 0 && req.user.subscription.quantity === 1) {
    return next();
  }

  if (!req.amount_due_now) return next();

  // Stripe won't charge less than $0.50, we'll just take the hit
  if (req.amount_due_now <= 50) return next();

  try {
    const charge = await stripe.client().charges.create({
      amount: req.amount_due_now,
      currency: req.amount_due_currency || "usd",
      customer: req.user.subscription.customer,
      description: "Charge for the remaining billing period",
    });

    if (!charge) return next(new Error(BAD_CHARGE));
  } catch (err) {
    return next(err);
  }

  next();
}

module.exports = CreateBlog;
