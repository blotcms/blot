const express = require("express");
const Transfer = new express.Router();
const config = require("config");

const checkPassword = require("dashboard/account/util/checkPassword");
const passwordLimit = require("dashboard/account/util/passwordLimit");
const transferInvite = require("models/blog/transferInvite");
const Email = require("helper/email");

// The owner offers the site to someone by email: they get a link, valid for
// a week, to accept it (dashboard/account/transfer.js). The owner sees the
// offer here and can cancel it. Nothing moves until it is accepted.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

    if (!EMAIL.test(email) || email.length > 254)
      return next(new Error("Please enter the email address to send it to"));

    if (email === String(req.user.email).toLowerCase())
      return next(new Error("That is your own email address"));

    try {
      const token = await transferInvite.create(
        req.blog.id,
        req.user.uid,
        email
      );

      await Email.SITE_TRANSFER_OFFER(null, {
        email: email,
        owner: req.user.email,
        siteName: req.blog.pretty.label,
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
    await transferInvite.cancel(req.blog.id);
  } catch (err) {
    return next(err);
  }

  res.message(res.locals.base + "/settings/transfer", "Cancelled the transfer");
});

module.exports = Transfer;
