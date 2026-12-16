const express = require("express");
const Delete = new express.Router();
const pretty = require("../../helper/prettyPrice");
const plans = require("../../models/plans");

const checkPassword = require("../account/util/checkPassword");
const passwordLimit = require("../account/util/passwordLimit");

const Blog = require("../../models/blog");
const Entries = require("../../models/entries");
const Template = require("../../models/template");
const punycode = require("../../helper/punycode");

const config = require("../../config");
const decreaseSubscription = require("../../helper/decreaseSubscription");
const alertBlogRemoval = require("../../helper/alertBlogRemoval");
const removalBilling = require("../../models/blog/removalBilling");

// Save any changes to the user's subscription
// then remove the blogID from the list of blogs
// owned by the user.
// Finally delete the blog's generated assets (cached images,
// avatars, ...) through storage/assets. Also delete
// the contents blog's folder on the server.
// Delete the credentials used to sync the blog's folder
const deleteSite = [
  passwordLimit,
  checkPassword,
  async function (req, res, next) {
    try {
      // Before the removal starts, so a kill from here on leaves the
      // reduction of the subscription to the scheduler
      await removalBilling.record(req.blog.id, req.user.uid);
      await Blog.remove(req.blog.id);
    } catch (err) {
      return next(err);
    }

    next();
  },
  async function (req, res, next) {
    try {
      await decreaseSubscription(req.user.uid);
      await removalBilling.clear(req.blog.id);
    } catch (err) {
      // The blog is gone and the record stays for the scheduler to retry
      await alertBlogRemoval(
        "could not reduce the subscription of " + req.user.uid,
        "After " + req.blog.id + " was deleted: " + err.message
      );
    }

    next();
  },
  function (req, res) {
    // In order to decrease the quantity of a PayPal
    // subscription we need to redirect the user to
    // PayPal to confirm the change.
    if (req.user.paypal.status && req.user.blogs.length > 0) {
      return res.message(
        "/account/delete-blog-paypal",
        "Deleted " + req.blog.title
      );
    }
    res.message("/sites", "Deleted " + req.blog.title);
  },
];

Delete.route("/")

  // Verify the blog to be closed is owned
  // by the current user and load it into locals.
  // Work out how much we need to change the subscription
  // by after the blog has been deleted.
  .all(calculateSubscriptionChange)

  // The first step: delete, or don't, with what it means
  .get(function (req, res) {
    res.locals.title = "Delete " + req.blog.pretty.label;
    res.locals.breadcrumbs.add("Delete site", "delete");
    res.render("dashboard/site/delete");
  })

  // Deleting was a POST to /delete before the confirm step; keep it working
  .post(deleteSite);

// The second step: what will go, an export to download first, and the
// password. Its form posts back here, so a wrong password shows here too.
Delete.post("/confirm", calculateSubscriptionChange, deleteSite);

Delete.get(
  "/confirm",
  calculateSubscriptionChange,
  async function (req, res, next) {
    try {
      res.locals.deleteSummary = await summarise(req.blog);
    } catch (err) {
      return next(err);
    }

    res.locals.title = "Delete " + req.blog.pretty.label;
    res.locals.breadcrumbs.add("Delete site", "delete");
    res.locals.breadcrumbs.add("Confirm", "confirm");
    res.render("dashboard/site/delete-confirm");
  }
);

function count(n, one, many) {
  return n.toLocaleString("en-US") + " " + (n === 1 ? one : many);
}

// One line per thing the delete removes or stops: posts and other entries,
// the blog's own templates, and the addresses which stop working
async function summarise(blog) {
  const [posts, pages, drafts, scheduled, templates] = await Promise.all([
    Entries.getListTotal(blog.id, "entries"),
    Entries.getListTotal(blog.id, "pages"),
    Entries.getListTotal(blog.id, "drafts"),
    Entries.getListTotal(blog.id, "scheduled"),
    Template.getTemplateList(blog.id),
  ]);
  const own = Object.values(templates || {}).filter(
    (template) => template && template.owner === blog.id
  ).length;

  const lines = [count(posts, "post", "posts")];
  if (pages) lines.push(count(pages, "page", "pages"));
  if (drafts) lines.push(count(drafts, "draft", "drafts"));
  if (scheduled)
    lines.push(count(scheduled, "scheduled post", "scheduled posts"));
  if (own)
    lines.push(count(own, "template", "templates") + " you made or changed");
  lines.push("Its settings, redirects and connection to your folder");
  if (blog.domain)
    lines.push(punycode.toUnicode(blog.domain) + " will stop working");
  lines.push(blog.handle + "." + config.host + " will stop working");

  return lines.map((text) => ({ text }));
}

function calculateSubscriptionChange(req, res, next) {
  const subscription = req.user.subscription;

  // The user does not have an active subscription
  // so proceed to the next middleware
  if (!subscription || !subscription.status || subscription.status !== "active")
    return next();

  const currentQuantity = req.user.subscription.quantity;
  let newQuantity = req.user.blogs.length - 1;

  // Quantity cannot go below 1
  // You must pay for at least one blog to keep an account open
  // We only decrease the quantity on the Stripe plan if you are
  // paying for all of your blogs.
  if (newQuantity < 1) newQuantity = 1;

  // You can't increase your bill by deleting a blog
  // Some early users have free blogs for various
  // reasons. Handle this case here.
  if (newQuantity >= currentQuantity) return next();

  // In the subscription's own currency, from the price list or the Price
  const plan = plans.fromSubscription(req.user.subscription);

  if (plan)
    res.locals.reduction = pretty(
      (currentQuantity - newQuantity) * plan.amount,
      plan.currency
    );
  req.newQuantity = newQuantity;

  return next();
}

module.exports = Delete;
