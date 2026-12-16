const Express = require("express");
const safeThen = require("./safeThen");

const blockCrawlers = require("./blockCrawlers");
const checkToken = require("./checkToken");
const checkReset = require("./checkReset");
const checkEmail = require("./checkEmail");
const checkPassword = require("./checkPassword");
const checkTotp = require("./checkTotp");
const rateLimitTotp = require("./rateLimitTotp");
const pendingTotp = require("./pendingTotp");
const errorHandler = require("./errorHandler");
const { redisUnavailableHandler } = require("../../helper/redisUnavailable");
const redirect = require("./redirect");

const form = new Express.Router();

// Used to give context to the user when not logged in.
// E.g. please log in to access the Services page
const DASHBOARD_PAGE_DESCRIPTION = {
  "/questions/ask": "ask a question",
  "/settings/urls/redirects": "set up redirects on your dashboard",
  "/settings/404s": "view 404s on your dashboard",
  "/settings/permalinks": "set the link format on your dashboard",
  "/settings/links": "edit the links on your dashboard",
  "/sites/default/settings/redirects": "set up redirects on your dashboard",
  "/sites/default/settings/redirects/404s": "view 404s on your dashboard",
  "/sites/default/settings/links": "edit the links on your dashboard",
};

form.use(function (req, res, next) {
  // Send logged-in users to the dashboard unless we're using
  // a one-time log-in link
  if (req.session && req.session.uid && !req.query.token) {
    const then = safeThen(req.query.then || (req.body && req.body.then));
    return res.redirect(then);
  }

  res.header("Cache-Control", "no-cache");
  res.locals.title = "Log in";
  res.locals.from = req.query.from;
  res.locals.then = req.query.then;
  res.locals.then_description = DASHBOARD_PAGE_DESCRIPTION[req.query.then];

  return next();
});

form
  .route("/reset")

  .all(function (req, res, next) {
    next();
  })

  .get(function (req, res) {
    res.locals.title = "Reset password";
    res.locals.email = req.query.email;
    res.render("dashboard/log-in/reset");
  })

  .post(checkEmail, checkReset, errorHandler)

  .post(redisUnavailableHandler)

  .post(function (err, req, res, next) {
    res.render("dashboard/log-in/reset");
  });

form
  .route("/two-factor")

  .all(function (req, res, next) {
    if (!pendingTotp.get(req)) return res.redirect("/sites/log-in");
    res.locals.title = "Two-factor authentication";
    next();
  })

  .get(function (req, res) {
    res.render("dashboard/log-in/two-factor");
  })

  .post(rateLimitTotp, checkTotp)

  .all(errorHandler)

  .all(redisUnavailableHandler)

  .all(function (err, req, res, next) {
    res.render("dashboard/log-in/two-factor");
  });

form
  .route("/")

  .get(blockCrawlers, redirect, checkToken, function (req, res) {
    // if we've been sent from the 'log out' page this will be true
    res.locals.out = req.query.out;
    res.render("dashboard/log-in");
  })

  .post(require("./rateLimit"), checkEmail, checkReset, checkPassword)

  .all(errorHandler)

  .all(redisUnavailableHandler)

  .all(function (err, req, res, next) {
    if (req.body && req.body.reset !== undefined)
      return res.redirect("/log-in/reset");
    res.render("dashboard/log-in");
  });

module.exports = form;
