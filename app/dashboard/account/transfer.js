const express = require("express");
const config = require("../../config");
const Blog = require("../../models/blog");
const User = require("../../models/user");
const plans = require("../../models/plans");
const transferInvite = require("../../models/blog/transferInvite");
const Email = require("../../helper/email");
const escapeMarkdown = require("../../helper/escapeMarkdown");
const client = require("../../models/client");
const billing = require("./create-site").billing;
const updatePayPalSubscription =
  require("../webhooks/paypal_webhook").updateSubscription;

// Accepting a site its owner offered (dashboard/site/transfer.js). The link
// in the offer's email, /sites/transfer/<token>, works signed out: it keeps
// the token in the session and sends the visitor here once they log in, or
// through sign-up, whose first-site step comes here instead
// (dashboard/account/create-site.js), the site they paid for covering this
// one. Accepting adds a site to the bill exactly as creating one does: the
// same quote, payment and 3D Secure steps.

const NOT_FOUND =
  "This transfer has expired or was cancelled. Ask the site's owner to send a new link.";

// The public link: /sites/transfer/:token, before the dashboard's log-in check
const offer = new express.Router();

offer.get("/:token", async function (req, res, next) {
  let record, blog;

  try {
    record = await transferInvite.get(req.params.token);
    blog = record && (await Blog.get({ id: record.blogID }));
  } catch (err) {
    return next(err);
  }

  if (!record || !blog) {
    res.status(404);
    return res.render("dashboard/transfer-offer", { title: "Transfer" });
  }

  req.session.transferToken = record.token;

  if (req.session.uid)
    return res.redirect("/sites/account/transfer/" + record.token);

  const then = encodeURIComponent("/sites/account/transfer/" + record.token);

  res.render("dashboard/transfer-offer", {
    title: "Transfer " + Blog.extend(blog).pretty.label,
    offer: {
      siteName: Blog.extend(blog).pretty.label,
      logIn: "/sites/log-in?then=" + then,
    },
  });
});

// The page to accept it: /sites/account/transfer/:token
const accept = new express.Router();

accept.use("/:token", loadOffer);

accept.get("/:token/paypal", async function (req, res, next) {
  // Back from adding a site to the subscription on PayPal: read it again
  try {
    if (req.user.paypal.id) await updatePayPalSubscription(req.user.paypal.id);
  } catch (err) {
    return next(err);
  }
  res.redirect(req.baseUrl + "/" + req.offer.token);
});

accept.get("/:token", function (req, res) {
  const label = req.offerBlog.pretty.label;

  // Account › Transfer › <token>: the token is no page of its own
  res.locals.breadcrumbs = res.locals.breadcrumbs.slice(0, -1);
  res.locals.breadcrumbs[res.locals.breadcrumbs.length - 1] = {
    label: "Accept transfer",
    last: true,
  };

  if (billing.paypalSeatNeeded(req.user)) {
    return res.render("dashboard/account/transfer", {
      title: "Accept " + label,
      siteName: label,
      owner: req.offer.ownerEmail,
      token: req.offer.token,
      paypal: {
        cost: billing.costOf(req.user),
        new_quantity: req.user.blogs.length + 1,
        redirect: req.baseUrl + "/" + req.offer.token + "/paypal",
        client_id: config.paypal.client_id,
        currency: (
          (plans.fromPaypal(req.user.paypal.plan_id) || {}).currency || "usd"
        ).toUpperCase(),
      },
    });
  }

  res.render("dashboard/account/transfer", {
    title: "Accept " + label,
    siteName: label,
    owner: req.offer.ownerEmail,
    token: req.offer.token,
    cost: billing.costOf(req.user),
  });
});

accept.post(
  "/:token",
  billing.restoreForm,
  billing.validateSubscription,
  billing.confirmSubscription,
  requireAgreedCost,
  reserve,
  billing.updateSubscription,
  async function (req, res, next) {
    let claimed;

    try {
      claimed = await transferInvite.claim(req.offer);
    } catch (err) {
      return next(err);
    }

    if (!claimed)
      return res.message(
        "/sites",
        new Error(
          "This transfer was cancelled or accepted meanwhile. If you paid, the payment covers your next site."
        )
      );

    const blog = req.offerBlog;
    const cloudFolder = blog.client && blog.client !== "git";

    try {
      await Blog.transfer(blog.id, req.user.uid);
    } catch (err) {
      return next(err);
    }

    delete req.session.transferToken;

    const former = await User.getById(req.offer.from);
    const locals = {
      // Escaped for the Markdown body; the subject is plain text
      siteTitle: blog.pretty.label,
      siteName: escapeMarkdown(blog.pretty.label),
      owner: escapeMarkdown(former && former.email),
      recipient: escapeMarkdown(req.user.email),
      url: config.protocol + config.host + "/sites/" + blog.handle,
      paypal: !!(former && former.paypal && former.paypal.status),
    };

    // Each its own copy: the email helper fills in the account's own
    // fields, email included, on the object it is given
    Email.SITE_TRANSFERRED(req.offer.from, { ...locals });
    Email.SITE_RECEIVED(req.user.uid, { ...locals });

    if (cloudFolder)
      return res.message(
        "/sites/" + blog.handle + "/sync",
        "This site is yours. Connect your own folder to it."
      );

    res.message("/sites/" + blog.handle, "This site is yours");
  }
);

// "Not now": forget the link, so a new account isn't sent back here instead
// of creating its first site
accept.get("/:token/later", function (req, res) {
  delete req.session.transferToken;
  res.redirect("/sites");
});

// Held while they pay, so the owner can't cancel or replace the offer
// meanwhile (transferInvite.reserve)
async function reserve(req, res, next) {
  try {
    if (await transferInvite.reserve(req.offer, req.user.uid)) return next();
  } catch (err) {
    return next(err);
  }

  res.message(
    "/sites",
    new Error("Someone else is accepting this transfer right now.")
  );
}

// The offer in the URL, for a signed-in account other than the owner's
async function loadOffer(req, res, next) {
  let record, blog, owner;

  try {
    record = await transferInvite.get(req.params.token);
    blog = record && (await Blog.get({ id: record.blogID }));
    owner = blog && (await User.getById(blog.owner));
  } catch (err) {
    return next(err);
  }

  // Gone, the site changed hands since the offer was made, or it is being
  // deleted
  const removing =
    blog && (await client.zScore(Blog.key.removing, blog.id)) !== null;

  if (!record || !blog || blog.owner !== record.from || !owner || removing) {
    if (req.session.transferToken === req.params.token)
      delete req.session.transferToken;
    return res.message("/sites", new Error(NOT_FOUND));
  }

  if (blog.owner === req.user.uid) {
    delete req.session.transferToken;
    return res.message(
      "/sites",
      new Error(
        "You sent this transfer. The person you sent it to needs to open the link while logged in to their own account."
      )
    );
  }

  record.ownerEmail = owner.email;
  req.offer = record;
  req.offerBlog = Blog.extend(blog);
  next();
}

// The bill changes only as the page showed: the form posts back its quote
function requireAgreedCost(req, res, next) {
  const back = req.baseUrl + "/" + req.offer.token;

  if (billing.paypalSeatNeeded(req.user)) return res.redirect(back);

  const cost = billing.costOf(req.user);

  if (req.body.quote === cost.quote) return next();

  res.message(
    back,
    new Error(
      "What the site costs you has changed. Check the new amount, then accept it."
    )
  );
}

module.exports = accept;
module.exports.offer = offer;
