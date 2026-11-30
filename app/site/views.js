const mustache = require("helper/express-mustache");
const config = require("config");
const {
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_LENGTH,
} = require("models/user/auth-limits");
const cdnURLHelper = require("documentation/tools/cdn-url-helper");

// The view engine and the locals every page of the site (the dashboard and
// the public pages) renders with. ./index.js applies them to the site, and
// documentation/prerender.js to the app it builds the public pages with, so
// a page built ahead is the page the site would have rendered.
module.exports = function configureViews(app) {
  const VIEW_DIRECTORY = config.views_directory;

  // Cache ID is used for the static assets
  // eventually remove this when you merge
  // the assets into a single file
  const cacheID = Date.now();

  app.locals.maxEmailLength = MAX_EMAIL_LENGTH;
  app.locals.maxPasswordLength = MAX_PASSWORD_LENGTH;

  // Register the engine we will use to
  // render the views.
  app.set("view engine", "html");
  app.set("views", VIEW_DIRECTORY);
  app.engine("html", mustache);

  // For when we want to cache templates
  if (config.environment !== "development") {
    app.enable("view cache");
  }

  const { plan } = config.stripe;

  app.locals.layout = "partials/layout";
  app.locals.ip = config.ip;
  app.locals.date = require("documentation/dates");
  app.locals.price = "$" + plan.split("_").pop();
  app.locals.interval = plan.startsWith("monthly") ? "month" : "year";
  // The plan on the other interval (config.stripe.plan_map), for the
  // pricing page's answer about annual billing
  app.locals.annualPrice =
    "$" +
    (plan.startsWith("yearly") ? plan : config.stripe.plan_map[plan])
      .split("_")
      .pop();
  app.locals.cacheID = cacheID;
  // The public footer's "Updated …" (partials/footer.html)
  app.locals.updated = require("documentation/tools/last-commit");

  app.locals.cdnURL = config.cdn.origin;
  app.locals.cdn = cdnURLHelper({ cacheID, viewDirectory: VIEW_DIRECTORY });
};
