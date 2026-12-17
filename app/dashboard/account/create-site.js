const Express = require("express");
const CreateBlog = new Express.Router();
const Blog = require("../../models/blog");
const prettyPrice = require("../../helper/prettyPrice");
const plans = require("../../models/plans");
const config = require("../../config");
// The SSL-cert warmup below fetches the new blog's URL, which is a user-set
// custom domain when one is configured; fetch it in the sandbox.
const sandboxFetch = require("../../sandbox/fetch");
const stripe = require("../../helper/stripe");
const User = require("../../models/user");
const Template = require("../../models/template");
const Email = require("../../helper/email");
const ERR = "Could not change your subscription.";
const updatePayPalSubscription =
  require("../webhooks/paypal_webhook").updateSubscription;

const randomChars = require("./util/randomChars");
const handleFromTitle = require("./util/handleFromTitle");
const validateTitle = require("../../models/blog/validate/title");
const checkStripeSubscription = require("./util/stripeSubscription");
const signupSteps = require("../sign-up/steps");
const cardPayment = require("./util/cardPayment");

// The name of this page's payments in the session (util/cardPayment)
const FLOW = "create-site";

// The fields of the form kept while the bank confirms a payment
const FORM_FIELDS = [
  "title",
  "no_title",
  "timeZone",
  "quote",
  "from_import",
  "template",
];

// A template picked on its page by someone signed in ("Start with this
// template", dashboard/sign-up/index.js) comes as ?template=<slug>, and the
// form posts it back. Only one of Blot's own templates: { slug, name }, or
// null for anything else
const TEMPLATE_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

async function chosenTemplate(slug) {
  if (typeof slug !== "string" || !TEMPLATE_SLUG.test(slug)) return null;
  try {
    const metadata = await Template.getMetadata("SITE:" + slug);
    return { slug, name: metadata.name || slug };
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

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

    const before = parseInt(req.user.paypal.quantity, 10) || 0;
    await updatePayPalSubscription(req.user.paypal.id);

    // The customer just paid PayPal for another site: the site they create
    // next changed their bill, so it sends the admin alert (shouldAlert)
    const fresh = await getUserById(req.user.uid);
    const after = parseInt(fresh && fresh.paypal && fresh.paypal.quantity, 10);
    if (after > before && req.session) req.session.paypalSeatPaid = true;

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

  .all(describeCost)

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

  // A PayPal customer adds a site to their subscription on PayPal first
  .get(function (req, res, next) {
    if (paypalSeatNeeded(req.user))
      return res.redirect(req.baseUrl + "/inform-paypal");
    next();
  })

  .get(describeCost)

  // Someone who signed up from a transfer link accepts that site instead of
  // creating a first one: the site they paid for covers it
  .get(function (req, res, next) {
    const token = req.session && req.session.transferToken;
    if (req.user.blogs.length === 0 && token)
      return res.redirect("/sites/account/transfer/" + token);
    next();
  })

  .get(async function (req, res, next) {
    const first_site = req.user.blogs.length === 0;
    let signupTemplate =
      first_site && req.session && req.session.signupTemplate;

    if (!first_site) {
      try {
        signupTemplate = await chosenTemplate(req.query.template);
      } catch (err) {
        return next(err);
      }
    }

    // The first site is sign-up's last step, so it looks like the others:
    // the public header with its close button, no sidebar or footer, and
    // the form in the white card under the steps (css/authenticate.css)
    if (first_site) {
      res.locals.breadcrumbs = [];
      res.locals.selected = {};
      res.locals.authenticatePage = true;
      res.locals.bodyClass = "authenticate-page sign-up-page";
      res.locals.signupSteps = signupSteps(2);
    }

    // Sent here from an import or the sites list to see the bill first:
    // the form posts their import and title again
    const imports = require("../../export/imports");
    const fromImport = imports.validID(req.query.import)
      ? req.query.import
      : null;
    const siteTitle =
      typeof req.query.title === "string" && req.query.title.trim()
        ? req.query.title.trim().slice(0, 200)
        : "Untitled site";

    res.render("dashboard/account/create-site", {
      title: "Create site",
      first_site,
      signupTemplate,
      fromImport,
      siteTitle,
    });
  })

  // confirm-payment.html posts back only the payment: the form it was for
  // was kept in the session
  .post(restoreForm)

  // Before anything is billed: a title the new site can't have would
  // otherwise fail only after the subscription was raised or the card charged
  .post(requireTitle)

  .post(rememberImport)

  .post(validateSubscription)

  // Before asking for consent or billing anything, make sure Stripe still
  // has the subscription the account says it has
  .post(confirmSubscription)

  .post(requireAgreedCost)

  // A Stripe customer pays now for the new site's share of the current
  // period, and for every site from the next renewal
  .post(updateSubscription, saveBlog, async (req, res) => {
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
  const imports = require("../../export/imports");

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
    const record = await require("../../export/imports").get(req.user.uid, id);

    if (!record || record.state !== "ready") return false;

    await require("../../export/restore/job").start(req.blog.id, {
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

// Whether a PayPal customer must add a site to their subscription on PayPal
// before creating one: they pay for no more sites than they have. PayPal
// revises the subscription itself, so consent on Blot's form isn't enough.
function paypalSeatNeeded(user) {
  return Boolean(
    !(user.subscription && user.subscription.status) &&
    user.paypal &&
    user.paypal.status === "ACTIVE" &&
    !(parseInt(user.paypal.quantity, 10) > user.blogs.length)
  );
}

// Creates a site that changes the bill only for the change the page
// showed: the form posts back the quote it was drawn with (costOf). A
// price, quantity or cancellation that changed since, or a form from
// elsewhere, goes back to the page to be read again. A PayPal customer adds the site on PayPal first.
function requireAgreedCost(req, res, next) {
  if (paypalSeatNeeded(req.user)) {
    return res.redirect(req.baseUrl + "/inform-paypal");
  }

  const cost = costOf(req.user);

  // Nothing to agree to: the first site, or one already paid for
  if (!cost.change && !cost.restart) return next();

  if (req.body.quote === cost.quote) return next();

  // From a button with no amount beside it (the sites list, an import):
  // the page shows it first, keeping the import and title to post again
  if (!req.body.quote) {
    const query = new URLSearchParams();
    if (require("../../export/imports").validID(req.body.from_import))
      query.set("import", req.body.from_import);
    if (typeof req.body.title === "string" && req.body.title.trim())
      query.set("title", req.body.title.trim().slice(0, 200));
    if (typeof req.body.template === "string" && req.body.template)
      query.set("template", req.body.template);
    const search = query.toString();
    return res.redirect(req.baseUrl + (search ? "?" + search : ""));
  }

  const template =
    typeof req.body.template === "string" && req.body.template
      ? "?template=" + encodeURIComponent(req.body.template)
      : "";

  res.message(
    req.baseUrl + template,
    new Error(
      "What a new site costs has changed. Check the new amount, then create the site."
    )
  );
}

// What creating a site does to the customer's bill, for the page to state
// before they press Create site: res.locals.cost, from costOf. The form
// posts back its quote, and the POST refuses one that no longer matches,
// so what is charged is what the page showed.
function describeCost(req, res, next) {
  res.locals.cost = costOf(req.user);
  next();
}

// { quote } alone when the site changes nothing (the first site, an
// account with no subscription), else one of:
//
// - covered: the subscription already pays for a site more than the
//   account has, so the bill doesn't change. { covered, restart, current }
// - change: the bill goes from current to total, from the next renewal
//   (date). { change, price, interval, sites, current, total, date,
//   restart, paypal, today }
//
// Amounts are in the subscription's own currency, at its own price
// (models/plans, legacy prices included), never the Price's USD amount.
// today, Stripe only, is the new site's share of the current period, which
// Stripe charges now (proration_behavior "always_invoice" in
// updateSubscription). Stripe works it out to the second and takes any
// credit on the account off it, so the page's figure is close, not exact.
// PayPal charges for the site from the next bill, so it has no today.
// restart: a Stripe subscription set to cancel, which a new site restarts.
function costOf(user) {
  const subscription = user.subscription || {};
  const stripePlan = subscription.status
    ? plans.fromSubscription(subscription)
    : null;
  const paypalPlan =
    !subscription.status && user.paypal && user.paypal.status
      ? plans.fromPaypal(user.paypal.plan_id)
      : null;
  const plan = stripePlan || paypalPlan;

  if (!plan) return { quote: "none" };

  const paidFor = stripePlan
    ? parseInt(subscription.quantity, 10) || 0
    : parseInt(user.paypal.quantity, 10) || 0;
  const restart = !!(stripePlan && subscription.cancel_at_period_end);
  const date = (user.pretty && user.pretty.expiry) || "";
  const current = prettyPrice(
    plan.amount * Math.max(1, paidFor),
    plan.currency
  );

  if (paidFor > user.blogs.length) {
    return {
      covered: true,
      restart: restart,
      current: current,
      interval: plan.interval,
      date: date,
      quote: ["covered", restart ? "restart" : "", current].join(":"),
    };
  }

  const sites = user.blogs.length + 1;

  const cost = {
    change: true,
    price: prettyPrice(plan.amount, plan.currency),
    interval: plan.interval,
    sites: sites,
    current: current,
    total: prettyPrice(plan.amount * sites, plan.currency),
    date: date,
    restart: restart,
    paypal: !stripePlan,
  };

  const start = subscription.current_period_start;
  const end = subscription.current_period_end;

  if (stripePlan && start && end && end * 1000 > Date.now()) {
    const share = (end * 1000 - Date.now()) / ((end - start) * 1000);
    // Every site the subscription starts paying for: one, or more for an
    // account with sites it never paid for (dashboard/site/delete.js),
    // whose quantity rises to all of them
    cost.today = prettyPrice(
      Math.round(Math.min(1, share) * plan.amount * (sites - paidFor)),
      plan.currency
    );
  }

  // today moves by the second, so it isn't part of the quote
  cost.quote = [
    "change",
    restart ? "restart" : "",
    cost.current,
    cost.total,
  ].join(":");

  return cost;
}

// confirm-payment.html posts back the payment's id and nothing else: the
// rest of the form the payment was for was kept in the session
function restoreForm(req, res, next) {
  const returned = cardPayment.returnedIntent(req.body, "pi_");

  if (!returned) return next();

  const form = cardPayment.pendingQuantityForm(req, FLOW);

  if (!form) {
    const expired = new Error("Your payment took too long. Please try again.");
    return next(expired);
  }

  req.body = Object.assign({}, form, { intent: returned });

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
  const blogCount = req.user.blogs.length;

  try {
    if (req.user.paypal && req.user.paypal.id) {
      // updatePayPalSubscription refetches from PayPal and persists it.
      await updatePayPalSubscription(req.user.paypal.id);
      // Reload so we read the freshly-persisted quantity, not the stale one.
      const fresh = await getUserById(req.user.uid);
      if (fresh && fresh.paypal) req.user.paypal = fresh.paypal;
    }
  } catch (err) {
    return next(err);
  }

  const paidQuantity = req.user.paypal
    ? parseInt(req.user.paypal.quantity, 10)
    : 0;

  // They were sent here to pay for this site, so it changed their bill
  if (paidQuantity > blogCount) {
    req.siteChangedBill = true;
    return next();
  }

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
  let title, handle;

  if (req.body.no_title) {
    title = "Untitled";
    handle = "untitled" + randomChars(5);
  } else if (!req.body.title) {
    return next(new Error("Please enter a title"));
  } else {
    title = req.body.title;
    handle = handleFromTitle(title);
  }

  const newBlog = {
    title: title,
    handle: handle,
    timeZone: req.body.timeZone,
  };

  // The template picked before signing up ("Use this template", sign-up/
  // index.js) is installed on the first site as it's created; a later
  // site's comes with the form
  const chosen =
    req.user.blogs.length === 0 && req.session && req.session.signupTemplate;
  if (chosen) newBlog.template = "SITE:" + chosen.slug;

  if (!chosen && req.body.template) {
    try {
      const picked = await chosenTemplate(req.body.template);
      if (picked) newBlog.template = "SITE:" + picked.slug;
    } catch (err) {
      return next(err);
    }
  }

  let blog;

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

  if (req.session && req.session.paypalSeatPaid) {
    delete req.session.paypalSeatPaid;
    req.siteChangedBill = true;
  }

  if (shouldAlert(req)) Email.CREATED_BLOG(req.user.uid);

  req.blog = blog;

  next();
}

// The "User created site" alert is for a change to what someone pays, as the
// "User deleted site" alert is (helper/decreaseSubscription). A site that goes
// into a place already paid for, such as a customer replacing the only site
// they deleted, changes nothing and sends none. A new account's first site
// still does: signing up sends no alert of its own.
const NEW_ACCOUNT = 24 * 60 * 60 * 1000;

function shouldAlert(req) {
  if (req.siteChangedBill) return true;

  const user = req.user;
  const subscription = user.subscription || {};
  const created =
    user.created || (subscription.created ? subscription.created * 1000 : 0);

  return !created || Date.now() - created < NEW_ACCOUNT;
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

  // The first site is already paid for by a subscription for one site
  const quantity = req.user.blogs.length + 1;
  const returned = cardPayment.returnedIntent(req.body, "pi_");
  let subscription = req.user.subscription;

  try {
    // A site more than the subscription pays for: the customer pays now
    // for its share of the current period, through 3D Secure if the bank
    // wants it. The quantity rises only once that is paid.
    if (returned) {
      subscription = await cardPayment.finishQuantity(req, FLOW, returned);
      await User.set(req.user.uid, { subscription: subscription });
      req.siteChangedBill = true;

      // The site this paid for was taken meanwhile by another Create site:
      // this one needs a payment of its own
      if (quantity > subscription.quantity) {
        const taken = new Error(
          "Your payment went through and was used for a site you created meanwhile. Please create this site again."
        );
        taken.userMessage = true;
        throw taken;
      }
    } else if (quantity > subscription.quantity) {
      subscription = await cardPayment.raiseQuantity(req, res, {
        flow: FLOW,
        subscription: subscription,
        quantity: quantity,
        keep: keptForm(req.body),
      });

      // The bank wants 3D Secure: confirm-payment.html is rendered
      if (!subscription) return;

      await User.set(req.user.uid, { subscription: subscription });
      req.siteChangedBill = true;
    }

    // Restarting charges nothing, and neither does a subscription that
    // paid for more sites than the account now has, which is lowered to
    // match as before
    if (restart || quantity < subscription.quantity) {
      subscription = await stripe
        .client()
        .subscriptions.update(subscription.id, {
          ...stripe.itemChange(subscription, { quantity: quantity }),
          ...(restart ? { cancel_at_period_end: false } : {}),
          proration_behavior: "none",
          expand: stripe.STORED_EXPAND,
        });

      if (!subscription) return next(new Error(ERR));

      await User.set(req.user.uid, { subscription: subscription });
      req.siteChangedBill = true;
    }
  } catch (err) {
    return next(err);
  }

  next();
}

// The fields of the create-site form, kept while the bank confirms its
// payment
function keptForm(body) {
  const form = {};

  for (const field of FORM_FIELDS) {
    if (typeof (body && body[field]) === "string") form[field] = body[field];
  }

  return form;
}

module.exports = CreateBlog;

// Accepting a site someone transfers (dashboard/account/transfer.js) adds a
// site to the bill as creating one does, so it takes the same steps
module.exports.billing = {
  costOf,
  paypalSeatNeeded,
  restoreForm,
  validateSubscription,
  confirmSubscription,
  updateSubscription,
};
