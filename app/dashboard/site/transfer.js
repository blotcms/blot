const express = require("express");
const Transfer = new express.Router();
const config = require("../../config");

const checkPassword = require("../account/util/checkPassword");
const passwordLimit = require("../account/util/passwordLimit");
const transferInvite = require("../../models/blog/transferInvite");
const Email = require("../../helper/email");
const escapeMarkdown = require("../../helper/escapeMarkdown");
const client = require("../../models/client");

// The owner offers the site to someone by email: they get a link, valid for
// a week, to accept it (dashboard/account/transfer.js). The owner sees the
// offer here and can cancel it. Nothing moves until it is accepted.

// One @, something before it, and a domain with a dot inside it. Checked by
// splitting rather than a regular expression, which can backtrack badly
function looksLikeEmail(email) {
  if (!email || email.length > 254 || /\s/.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2 || !parts[0]) return false;
  const domain = parts[1];
  const dot = domain.indexOf(".");
  return dot > 0 && !domain.endsWith(".");
}

// Each offer emails an address the owner types, so an account sends at most
// this many a day, counted in Redis so every container agrees
const OFFERS_PER_DAY = 10;

async function overDailyLimit(uid) {
  const counter = "transfer:sent:" + uid;
  // The day starts with the first offer (Redis 6.2 has no EXPIRE NX)
  const [, count] = await client
    .multi()
    .set(counter, "0", { NX: true, EX: 24 * 60 * 60 })
    .incr(counter)
    .exec();
  return Number(count) > OFFERS_PER_DAY;
}

const BEING_ACCEPTED =
  "The person you sent it to is accepting it right now. Try again in 15 minutes if it's still here.";

Transfer.get("/", async function (req, res, next) {
  try {
    const offer = await transferInvite.pending(req.blog.id);

    if (offer) {
      res.locals.offer = {
        email: offer.email,
        expires: new Date(
          offer.at + transferInvite.TTL_SECONDS * 1000
        ).toLocaleDateString("en-US", {
          day: "numeric",
          month: "long",
          year: "numeric",
          timeZone: req.blog.timeZone || "UTC",
        }),
      };
    }
  } catch (err) {
    return next(err);
  }

  res.locals.title = "Transfer " + req.blog.pretty.label;
  res.locals.breadcrumbs.add("Transfer site", "transfer");
  res.render("dashboard/site/transfer");
});

Transfer.post(
  "/",
  passwordLimit,
  checkPassword,
  async function (req, res, next) {
    const email =
      typeof req.body.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";

    if (!looksLikeEmail(email))
      return next(new Error("Please enter the email address to send it to"));

    if (email === String(req.user.email).toLowerCase())
      return next(new Error("That is your own email address"));

    try {
      if (await transferInvite.beingAccepted(req.blog.id))
        return next(new Error(BEING_ACCEPTED));

      if (await overDailyLimit(req.user.uid))
        return next(
          new Error("You've sent too many transfers today. Try again tomorrow.")
        );

      const token = await transferInvite.create(
        req.blog.id,
        req.user.uid,
        email
      );

      await Email.SITE_TRANSFER_OFFER(null, {
        email: email,
        // Escaped for the Markdown body; the subject is plain text
        ownerEmail: req.user.email,
        owner: escapeMarkdown(req.user.email),
        siteName: escapeMarkdown(req.blog.pretty.label),
        url: config.protocol + config.host + "/sites/transfer/" + token,
      });
    } catch (err) {
      return next(err);
    }

    res.message(
      res.locals.base + "/settings/transfer",
      "Sent a link to " + email
    );
  }
);

Transfer.post("/cancel", async function (req, res, next) {
  try {
    if (await transferInvite.beingAccepted(req.blog.id))
      return next(new Error(BEING_ACCEPTED));

    await transferInvite.cancel(req.blog.id);
  } catch (err) {
    return next(err);
  }

  res.message(res.locals.base + "/settings/transfer", "Cancelled the transfer");
});

module.exports = Transfer;
