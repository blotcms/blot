// What the payment form says went wrong. A failed step redirects back to
// its form with the message kept in the session (see the error handler at
// the end): the address only says that there is one, so nobody can link to
// the form with words of their own in it
var ERRORS = {
  charge: "Your card could not be charged. Check its details and try again.",
  // The payment may have gone through: the next attempt finds it
  // (cardPayment.startSubscription) rather than charging again
  unconfirmed:
    "We couldn't confirm your payment. Please try again: you won't be charged twice.",
  noEmail: "Enter your email address.",
  emailTooLong: "That email address is too long.",
  inUse: "That email address already has a Blot account.",
  noCurrency: "Blot is not available in that currency. Please choose another.",
};

// An error the customer can put right (a refused card, an email in use),
// shown on the form. Any other error that reaches the error handler is a
// failure: counted, logged and emailed to the maintainer (./events)
function customerError(message) {
  var err = new Error(message);
  err.expected = true;
  return err;
}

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
var events = require("./events");
var { emailIsTooLong, passwordIsTooLong } = require("models/user/auth-limits");
var signup = Express.Router();

signup.use(function (req, res, next) {
  // Someone signed in who picked a template ("Start with this template")
  // goes on to create a site with it (dashboard/account/create-site.js)
  if (req.session && req.session.uid) {
    var slug = req.query.template;
    if (typeof slug === "string" && TEMPLATE_SLUG.test(slug))
      return res.redirect(
        "/sites/account/create-site?template=" + encodeURIComponent(slug)
      );
    return res.redirect("/sites");
  }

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
    (req.method === "GET" || req.method === "POST") &&
    (req.path === "/" ||
      (req.path === "/paypal" && !req.query.subscriptionID)) &&
    req.query.error === undefined &&
    req.session
  ) {
    // The form opened afresh, without a template, starts without one.
    // A failed payment comes back here with ?error, and keeps it. The
    // payment form posts to its own ?template, so a sign-up link
    // prefetched in the meantime (js/sign-up-modal.js) can't change the
    // template of the form someone is filling in.
    delete req.session.signupTemplate;
  }

  res.locals.signupTemplate = req.session && req.session.signupTemplate;

  // Each step's form in a white card on grey (css/authenticate.css)
  res.locals.bodyClass = (res.locals.bodyClass || "") + " sign-up-page";

  next();
});

// The message from a step that failed (see the error handler), shown once
signup.use(function (req, res, next) {
  if (req.method !== "GET" || !req.session) return next();

  if (req.query.error !== undefined && req.session.signUpError)
    res.locals.error = req.session.signUpError;

  if (req.query.error !== undefined && req.session.signUpEmail)
    res.locals.typedEmail = req.session.signUpEmail;

  delete req.session.signUpError;
  delete req.session.signUpEmail;
  next();
});

var paymentForm = signup.route("/");

// The form with PayPal chosen, which Pricing's question about PayPal links
// to. PayPal sends people back to the same address with the subscription
// it approved, which ./paypal checks
signup.get("/paypal", function (req, res, next) {
  if (req.query.subscriptionID) return next();
  renderPaymentForm(req, res, "paypal");
});

signup.use("/paypal", require("./paypal"));
var alreadyPaid = signup.route("/paid/:token");
var passwordForm = signup.route("/create-account");
signup.route("/first-site");

// For users who paid by PayPal or institutional customers
// who paid on Stripe I have a tool to skip the form using
// a generated access token.
alreadyPaid.get(function (req, res) {
  res.locals.title = "Sign up";
  res.locals.menu = { "sign-up": "selected" };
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
        customerError("Your sign up link is not valid. Please ask for another.")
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
      return next(customerError(ERRORS.noEmail));
    }

    if (emailIsTooLong(email.trim())) {
      return next(customerError(ERRORS.emailTooLong));
    }

    // Normalize the email here before storing it
    // in the browser's session
    email = email.trim().toLowerCase();

    const existingUser = await User.getByEmail(email);

    if (existingUser) return next(customerError(ERRORS.inUse));

    req.email = email;
  } catch (err) {
    return next(err);
  }

  next();
}

paymentForm.get(function (req, res) {
  renderPaymentForm(req, res, "card");
});

// method is the payment method chosen when the form opens, card or paypal
function renderPaymentForm(req, res, method) {
  if (
    req.session &&
    req.session.email &&
    (req.session.subscription || req.session.paypal)
  )
    return res.redirect(req.baseUrl + passwordForm.path);

  if (!config.stripe.key) {
    events.failed(new Error("Stripe key is not set"), { step: "payment form" });
    return res.redirect("/");
  }

  // Suggested from the visitor's country, with no menu to change it: the
  // form posts it back, and the server charges in it only if it's offered
  var chosen = currency.suggest(req);
  var plan = plans.current("month", chosen);

  res.locals.title = "Sign up";
  res.locals.menu = { "sign-up": "selected" };
  res.locals.signupSteps = signupSteps(1);
  res.locals.stripe_key = config.stripe.key;
  res.locals.currency = chosen;
  res.locals.price = plans.format(plan.amount, chosen);
  // For Apple Pay and Google Pay's sheet, in the currency's minor units
  res.locals.amount_minor = plan.amount;
  res.locals.total_due = plans.format(plan.amount, chosen, {
    minorUnits: true,
  });
  // PayPal has one plan per currency: with none for this one, only cards
  res.locals.paypal_plan = plan.paypal[0] || null;
  res.locals.paypal_currency = chosen.toUpperCase();
  res.locals.paypal_client_id = config.paypal.client_id;
  res.locals.paypalChosen = method === "paypal" && !!res.locals.paypal_plan;
  // Plain values for attributes: a Mustache section inside an attribute's
  // value can be read as unclosed (views/AGENTS.md)
  res.locals.payMethodClass = {
    card: res.locals.paypalChosen ? "" : "is-selected",
    paypal: res.locals.paypalChosen ? "is-selected" : "",
  };
  // The form posts to its own template (see the template middleware above)
  const template = res.locals.signupTemplate;
  res.locals.signUpAction =
    "/sites/sign-up" +
    (template ? "?template=" + encodeURIComponent(template.slug) : "");
  // The chosen template under the price, not the steps (sign-up-header.html)
  res.locals.templateUnderPrice = true;
  res.render("dashboard/sign-up");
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
    // The confirm page posts no email: the form gets back the one typed
    if (email) req.body.email = email;
    next(paymentError(err));
  }
});

paymentForm.post(validateEmail, async function (req, res, next) {
  // Paid already, in another tab or by a second click that reached here
  // after the first had finished: on to the next step, not a second charge
  if (req.session.email && (req.session.subscription || req.session.paypal))
    return res.redirect(req.baseUrl + passwordForm.path);

  let paymentMethod;

  try {
    paymentMethod = cardPayment.paymentMethodFrom(req.body);
  } catch (err) {
    return next(customerError(ERRORS.charge));
  }

  const email = req.email;

  // The currency the page showed. One no longer offered is refused rather
  // than charged in another currency than the one shown.
  const chosen = String((req.body && req.body.currency) || "usd").toLowerCase();

  if (!plans.isOffered(chosen)) return next(customerError(ERRORS.noCurrency));

  events.tried();

  const plan = plans.current("month", chosen);
  let price;

  try {
    price = await stripe.priceFor(plan);
  } catch (err) {
    return next(err);
  }

  let customer;
  let subscription;

  // Should the bank want 3D Secure, confirm-payment.html is drawn as one
  // of these steps: in their card, under their line
  res.locals.signUpStep = true;
  res.locals.signUpCardClass = "sign-up-card";
  res.locals.signupSteps = signupSteps(1);

  try {
    // Stripe.js makes a new PaymentMethod for each submission, so keyed on
    // it, a form sent twice at once (a double click, a resend) makes one
    // customer and one subscription, not two charges
    customer = await cardPayment.createCustomer(email, paymentMethod, {
      idempotencyKey: "sign-up-customer-" + paymentMethod,
    });

    subscription = await cardPayment.startSubscription(req, res, {
      flow: "sign-up",
      customer: customer.id,
      newCustomer: true,
      plan: price,
      currency: plan.currency,
      quantity: 1,
      paymentMethod: paymentMethod,
      idempotencyKey: "sign-up-subscription-" + paymentMethod,
      keep: { email: email },
    });
  } catch (err) {
    return next(paymentError(err));
  }

  // The bank wants 3D Secure: confirm-payment.html is rendered, and the
  // email waits in the session with the rest of what's needed to finish
  if (!subscription) return;

  finishPayment(req, res, email, subscription);
});

// Stripe's words for a card it refused are written for the person paying
// ("Your card has insufficient funds."), so they are shown as they are.
// Anything else is summed up, and the error handler counts it as a failure,
// with the original as its cause
function paymentError(err) {
  var declined = null;

  // The library puts the request's id before Stripe's own message
  if (err && err.type === "StripeCardError")
    declined = customerError((err.raw && err.raw.message) || err.message);
  else if (err && err.paymentFailed) declined = customerError(err.message);
  else if (err && err.userMessage) declined = customerError(err.message);
  // A PaymentMethod Stripe doesn't know: posted by something other than
  // the form's script, which only sends one Stripe has just made
  else if (
    err &&
    err.type === "StripeInvalidRequestError" &&
    err.code === "resource_missing" &&
    /payment_method/.test(err.param || "")
  )
    declined = customerError(ERRORS.charge);

  if (declined) {
    events.declined();
    return declined;
  }

  if (
    err &&
    [
      "StripeConnectionError",
      "StripeAPIError",
      "StripeIdempotencyError",
    ].indexOf(err.type) > -1
  )
    return new Error(ERRORS.unconfirmed, { cause: err });

  return new Error(ERRORS.charge, { cause: err });
}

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
  // Paid a moment ago, by card or PayPal: the page says so. Not for a
  // sign-up link (alreadyPaid), whose payment was made some other time
  res.locals.paymentReceived =
    !!req.session.paypal ||
    !!(req.session.subscription && req.session.subscription.customer);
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
      return next(customerError("Please choose an email address"));
    }

    if (!password) return next(customerError("Please choose a password"));

    if (emailIsTooLong(email.trim())) {
      return next(customerError("Email address is too long"));
    }

    if (passwordIsTooLong(password)) {
      return next(customerError("Password is too long"));
    }

    const passwordHash = await User.hashPassword(password);

    let user;

    try {
      user = await User.create(email, passwordHash, subscription, paypal);
    } catch (err) {
      // The email they typed can't be used (models/user/validate/email.js)
      if (err.code === "EINVALID" || err.code === "EEXISTS")
        err.expected = true;
      throw err;
    }

    events.created();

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

// A step that failed goes back to its form, which shows the message once
// (sign-up/index.html, password.html, paid.html). PayPal's errors go to
// /paypal, the form with PayPal chosen: without a subscriptionID it never
// goes back to PayPal. What was typed as the email is kept for the form
// to fill in again.
signup.use(function (err, req, res, next) {
  if (err && !err.expected) {
    events.failed(err.cause || err, {
      step: stepOf(req.path),
      email:
        (req.body && typeof req.body.email === "string" && req.body.email) ||
        (req.session && req.session.email),
    });
  }

  if (!err || !err.message || !req.session) return next(err);

  var path = req.path === "/" ? "" : req.path;

  req.session.signUpError = err.message;

  if (req.body && typeof req.body.email === "string")
    req.session.signUpEmail = req.body.email.trim().slice(0, 500);

  res.redirect(req.baseUrl + path + "?error");
});

// The step a failure happened at, for its email
function stepOf(path) {
  if (path === "/") return "payment";
  if (path.indexOf("/paypal") === 0) return "PayPal";
  if (path.indexOf("/paid/") === 0) return "sign-up link";
  if (path === "/create-account") return "account";
  return path;
}

module.exports = signup;
