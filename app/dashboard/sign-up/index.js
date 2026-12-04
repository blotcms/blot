// Error Messages
var BAD_CHARGE =
  "We were unable to charge your card. Please fill out the form and try again, it should work.";
var NO_EMAIL = "Please enter an email address";
var IN_USE = "That email address is already used by another Blot account.";
var DECLINED = "Your card was declined, please try again.";
var NO_CUSTOMER = "No Customer";
var NO_CURRENCY =
  "Blot is not available in that currency. Please choose another.";

var Express = require("express");
var { isRedisUnavailableError } = require("helper/redisUnavailable");
var config = require("config");
var cardPayment = require("dashboard/account/util/cardPayment");
var User = require("models/user");
var Template = require("models/template");
var signupSteps = require("./steps");
var plans = require("models/plans");
var stripe = require("helper/stripe");
var currency = require("./currency");
var { emailIsTooLong, passwordIsTooLong } = require("models/user/auth-limits");
var signup = Express.Router();

signup.use(function (req, res, next) {
  if (req.session && req.session.uid) return res.redirect("/sites");

  res.header("Cache-Control", "no-cache");

  return next();
});

// "Use this template" on a template's page (views/templates/template.html)
// links here with ?template=<slug>. The template is kept in the session
// through the sign-up steps, shown on each of them (sign-up-header.html),
// and installed on the first site when it's created
// (dashboard/account/create-site.js). A slug that isn't one of Blot's
// templates is ignored.
var TEMPLATE_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

signup.use(async function (req, res, next) {
  var slug = req.query.template;

  if (typeof slug === "string" && TEMPLATE_SLUG.test(slug)) {
    try {
      var metadata = await Template.getMetadata("SITE:" + slug);
      req.session.signupTemplate = { slug: slug, name: metadata.name || slug };
    } catch (err) {
      if (err.code !== "ENOENT") return next(err);
    }
  } else if (
    req.method === "GET" &&
    req.path === "/" &&
    req.query.error === undefined &&
    req.session
  ) {
    // The form opened afresh, without a template, starts without one.
    // A failed payment comes back here with ?error, and keeps it.
    delete req.session.signupTemplate;
  }

  res.locals.signupTemplate = req.session && req.session.signupTemplate;

  // Each step's form in a white card on grey (css/authenticate.css)
  res.locals.bodyClass = (res.locals.bodyClass || "") + " sign-up-page";

  // Wide enough, the template sits beside the form (css/authenticate.css)
  if (res.locals.signupTemplate)
    res.locals.bodyClass =
      (res.locals.bodyClass || "") + " has-sign-up-template";

  next();
});

signup.use("/paypal", require("./paypal"));

var paymentForm = signup.route("/");
var alreadyPaid = signup.route("/paid/:token");
var passwordForm = signup.route("/create-account");
signup.route("/first-site");

// For users who paid by PayPal or institutional customers
// who paid on Stripe I have a tool to skip the form using
// a generated access token.
alreadyPaid.get(function (req, res) {
  res.locals.title = "Sign up";
  res.locals.menu = { "sign-up": "selected" };
  res.locals.error = req.query.error;
  res.locals.signupSteps = signupSteps(1);
  res.render("dashboard/sign-up/paid");
});

alreadyPaid.post(validateEmail, async function (req, res, next) {
  try {
    // First we make sure that the access token passed is valid.
    try {
      await User.checkAccessToken(req.params.token);
    } catch (err) {
      // An outage is not an invalid link, let it reach the 503 handler
      if (isRedisUnavailableError(err)) return next(err);

      return next(
        new Error("Your sign up link is not valid. Please ask for another.")
      );
    }

    req.session.subscription = {};
    req.session.email = req.email;
    res.redirect(req.baseUrl + passwordForm.path);
  } catch (err) {
    next(err);
  }
});

async function validateEmail(req, res, next) {
  try {
    var email = req.body && req.body.email;

    if (typeof email !== "string" || !email.trim()) {
      return next(new Error(NO_EMAIL));
    }

    if (emailIsTooLong(email.trim())) {
      return next(new Error("Email address is too long"));
    }

    // Normalize the email here before storing it
    // in the browser's session
    email = email.trim().toLowerCase();

    const existingUser = await User.getByEmail(email);

    if (existingUser) return next(new Error(IN_USE));

    req.email = email;
  } catch (err) {
    return next(err);
  }

  next();
}

paymentForm.get(function (req, res, next) {
  if (
    req.session &&
    req.session.email &&
    (req.session.subscription || req.session.paypal)
  )
    return res.redirect(req.baseUrl + passwordForm.path);

  if (!config.stripe.key) {
    console.error("Warning: Stripe key is not set");
    return res.redirect("/");
  }

  var chosen = currency.choose(req, req.query.currency);

  // A currency picked from this page's menu is kept, as the public footer's
  // menu keeps it (js/currency.js), so other pages show it too
  if (currency.offered(req.query.currency))
    res.cookie("currency", chosen, {
      maxAge: 365 * 24 * 60 * 60 * 1000,
      sameSite: "lax",
      secure: true,
    });
  var plan = plans.current("month", chosen);

  res.locals.title = "Sign up";
  res.locals.menu = { "sign-up": "selected" };
  res.locals.signupSteps = signupSteps(1);
  res.locals.error = req.query.error;
  res.locals.stripe_key = config.stripe.key;
  res.locals.currency = chosen;
  res.locals.price = plans.format(plan.amount, chosen);
  res.locals.total_due = plans.format(plan.amount, chosen, {
    minorUnits: true,
  });
  res.locals.currencies = currencyChoices(chosen);
  res.locals.choose_currency = !!res.locals.currencies;
  // PayPal has one plan per currency: with none for this one, only cards
  res.locals.paypal_plan = plan.paypal[0] || null;
  res.locals.paypal_currency = chosen.toUpperCase();
  res.locals.paypal_client_id = config.paypal.client_id;
  res.render("dashboard/sign-up");
});

// The offered currencies for the page's currency menu, or null when USD is
// the only one, so the menu isn't shown
function currencyChoices(chosen) {
  var offered = plans.offeredCurrencies();

  if (offered.length < 2) return null;

  return offered.map(function (code) {
    var monthly = plans.current("month", code);
    return {
      code: code,
      label:
        code.toUpperCase() +
        " (" +
        plans.format(monthly.amount, code) +
        " per month)",
      selected: code === chosen,
    };
  });
}

// The first payment needed 3D Secure: confirm-payment.html posts the
// PaymentIntent back here, without the email field, so this runs first
paymentForm.post(async function (req, res, next) {
  var returned = cardPayment.returnedIntent(req.body, "pi_");

  if (!returned) return next();

  var pending = req.session && req.session.pendingSubscription;
  var email = pending && pending.keep.email;

  try {
    var subscription = await cardPayment.finishSubscription(
      req,
      "sign-up",
      returned
    );

    finishPayment(req, res, email, subscription);
  } catch (err) {
    next(err);
  }
});

paymentForm.post(validateEmail, async function (req, res, next) {
  let paymentMethod;

  try {
    paymentMethod = cardPayment.paymentMethodFrom(req.body);
  } catch (err) {
    return next(new Error(BAD_CHARGE));
  }

  const email = req.email;

  // The currency the page showed. One no longer offered is refused rather
  // than charged in another currency than the one shown.
  const chosen = String((req.body && req.body.currency) || "usd").toLowerCase();

  if (!plans.isOffered(chosen)) return next(new Error(NO_CURRENCY));

  const plan = plans.current("month", chosen);
  let price;

  try {
    price = await stripe.priceFor(plan);
  } catch (err) {
    return next(err);
  }

  let customer;

  try {
    customer = await cardPayment.createCustomer(email, paymentMethod);
  } catch (err) {
    if (err && err.type === "StripeCardError") {
      return next(new Error(DECLINED));
    }

    return next(new Error(BAD_CHARGE));
  }

  if (!customer) {
    return next(new Error(NO_CUSTOMER));
  }

  let subscription;

  try {
    subscription = await cardPayment.startSubscription(req, res, {
      flow: "sign-up",
      customer: customer.id,
      newCustomer: true,
      plan: price,
      currency: plan.currency,
      quantity: 1,
      paymentMethod: paymentMethod,
      keep: { email: email },
    });
  } catch (err) {
    return next(err);
  }

  // The bank wants 3D Secure: confirm-payment.html is rendered, and the
  // email waits in the session with the rest of what's needed to finish
  if (!subscription) return;

  finishPayment(req, res, email, subscription);
});

// Store the user's email and subscription so that when
// the user returns from Dropbox we know they have a blot account
function finishPayment(req, res, email, subscription) {
  req.session.email = email;
  req.session.subscription = subscription;
  res.redirect(req.baseUrl + passwordForm.path);
}

passwordForm.all(function (req, res, next) {
  if (
    !req.session ||
    !req.session.email ||
    (!req.session.subscription && !req.session.paypal)
  )
    return res.redirect(req.baseUrl + paymentForm.path);

  next();
});

passwordForm.get(function (req, res) {
  res.locals.title = "Sign up";
  res.locals.email = req.session.email;
  res.locals.subscription = !!req.session.subscription || !!req.session.paypal;
  res.locals.error = req.query.error;
  res.locals.change_email = req.query.change_email;
  res.locals.signupSteps = signupSteps(1);
  res.render("dashboard/sign-up/password");
});

passwordForm.post(async function (req, res, next) {
  try {
    var subscription = req.session.subscription || {};
    var paypal = req.session.paypal || {};
    var email = req.body && req.body.email;
    var password = req.body && req.body.password;

    if (typeof email !== "string" || !email.trim()) {
      return next(new Error("Please choose an email address"));
    }

    if (!password) return next(new Error("Please choose a password"));

    if (emailIsTooLong(email.trim())) {
      return next(new Error("Email address is too long"));
    }

    if (passwordIsTooLong(password)) {
      return next(new Error("Password is too long"));
    }

    const passwordHash = await User.hashPassword(password);

    const user = await User.create(email, passwordHash, subscription, paypal);

    // The user has changed their email since signing up
    // TODO: add logging
    if (
      subscription &&
      subscription.customer &&
      req.session.email !== user.email
    ) {
      cardPayment
        .client()
        .customers.update(subscription.customer, { email: user.email })
        .catch(function () {
          // TODO: handle this error but it's not
          // all that important
        });
    }

    delete req.session.email;
    delete req.session.subscription;
    delete req.session.paypal;

    // if you change this also change log-in
    res.cookie("signed_into_blot", "true", {
      domain: "",
      path: "/",
      secure: true,
      httpOnly: false,
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
      sameSite: "Lax",
    });

    // Scheduled in the background: the welcome email does not hold up sign up
    User.scheduleWelcomeEmail(user.uid).catch(function (err) {
      console.log(err);
    });

    req.session.uid = user.uid;
    res.redirect("/sites/account/create-site");
  } catch (err) {
    next(err);
  }
});

// Redis unreachable: 503 rather than echoing the error in the form
signup.use(require("helper/redisUnavailable").redisUnavailableHandler);

// This is error handling middleware
// specific to the sign up page
signup.use(function (err, req, res, next) {
  if (err && err.message) {
    // Back to the page in the currency it was showing
    var picked = req.body && req.body.currency;
    var query =
      typeof picked === "string" && plans.isOffered(picked)
        ? "&currency=" + encodeURIComponent(picked.toLowerCase())
        : "";

    return res.redirect(
      req.baseUrl +
        req.path +
        "?error=" +
        encodeURIComponent(err.message) +
        query
    );
  }

  next();
});

module.exports = signup;
