const express = require("express");
const crypto = require("crypto");
const cookieParser = require("cookie-parser");
const config = require("../../../config");
const clfdate = require("../../../helper/clfdate");
const Blog = require("../../../models/blog");
const followUpSync = require("../../util/followUpSync");
const buildQueue = require("../../../sync/buildQueue");
const database = require("../database");

const site = express.Router();

// Microsoft sends people back to
// blot.im/clients/onedrive/authenticate
// when they have signed in (or declined). The URL is the same every time, so
// the blog being connected comes from a cookie set before they left, as with
// Dropbox. The code and state are passed on to the dashboard, which checks
// them. An error (the person said no) is passed on too.
site.get("/authenticate", cookieParser(), function (req, res, next) {
  const handle = req.cookies.blogToAuthenticate;
  if (!handle) {
    return next(new Error("No blog to authenticate"));
  }

  const params = new URLSearchParams();
  for (const name of ["code", "state", "error", "error_description"]) {
    if (typeof req.query[name] === "string") params.set(name, req.query[name]);
  }

  res.clearCookie("blogToAuthenticate");
  // A same-origin path with everything percent-encoded
  res.redirect(
    "/sites/" +
      encodeURIComponent(handle) +
      "/client/onedrive/authenticate?" +
      params.toString()
  );
});

// Syncs a blog, or leaves a follow-up for any process to run once a sync
// already running has finished
const followUps = followUpSync("onedrive", async function (blogID) {
  const blog = await Blog.get({ id: blogID });
  if (!blog) return;

  await require("../sync")(blogID);
});

// For specs: the webhook syncs that are still running here
const activeSyncs = {};

// Used for testing purposes only to determine when a sync has finished
site.get("/webhook/syncs-finished/:blogID", async function (req, res, next) {
  try {
    const blogID = req.params.blogID;
    res.send(
      !activeSyncs[blogID] &&
        !(await followUps.pending(blogID)) &&
        !(await buildQueue.pending(blogID))
    );
  } catch (err) {
    next(err);
  }
});

// Compares two strings without leaking where they differ
function sameSecret(a, b) {
  const hash = (value) =>
    crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

let warnedAboutState = 0;

// A notification carries no detail: it means something changed in the
// account's app folder. Syncs every site on each account it names, and never
// rejects.
async function handleNotifications(notifications) {
  const secret = config.onedrive.webhook_secret;
  const subscriptions = new Set();

  for (const notification of notifications) {
    if (
      !notification ||
      typeof notification.subscriptionId !== "string" ||
      !secret ||
      typeof notification.clientState !== "string" ||
      !sameSecret(notification.clientState, secret)
    ) {
      // Once a minute at most: anyone can post here
      if (Date.now() - warnedAboutState > 60 * 1000) {
        warnedAboutState = Date.now();
        console.error(
          clfdate(),
          "OneDrive: Webhook notification ignored, wrong clientState"
        );
      }
      continue;
    }
    subscriptions.add(notification.subscriptionId);
  }

  await Promise.all(
    Array.from(subscriptions).map(async function (subscriptionId) {
      let blogIDs;
      try {
        const accountID = await database.accountForSubscription(subscriptionId);
        if (!accountID) return;
        blogIDs = await database.listBlogs(accountID);
      } catch (err) {
        console.error(clfdate(), "OneDrive: Webhook failed to list blogs", err);
        return;
      }

      await Promise.all(
        blogIDs.map(async function (blogID) {
          activeSyncs[blogID] = (activeSyncs[blogID] || 0) + 1;
          try {
            await followUps.run(blogID);
          } catch (err) {
            console.error(
              clfdate(),
              "OneDrive: Webhook sync error",
              blogID,
              err
            );
          } finally {
            activeSyncs[blogID]--;
          }
        })
      );
    })
  );
}

// Graph checks the URL by posting a validation token, which has to come back
// as plain text within ten seconds. Real notifications are JSON, and are
// answered with 202 before any sync starts.
site.post("/webhook", express.json({ limit: "256kb" }), function (req, res) {
  if (req.query.validationToken) {
    res.set("Content-Type", "text/plain");
    res.set("X-Content-Type-Options", "nosniff");
    return res.status(200).send(String(req.query.validationToken));
  }

  const notifications =
    req.body && Array.isArray(req.body.value) ? req.body.value : [];

  res.sendStatus(202);

  handleNotifications(notifications);
});

module.exports = site;
// Exposed for tests
module.exports.handleNotifications = handleNotifications;
module.exports.followUps = followUps;
