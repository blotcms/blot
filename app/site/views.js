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

  const plans = require("models/plans");
  const monthly = plans.current("month");
  const yearly = plans.current("year");

  app.locals.layout = "partials/layout";
  app.locals.ip = config.ip;
  app.locals.date = require("documentation/dates");
  app.locals.price = plans.format(monthly.amount, monthly.currency);
  app.locals.interval = monthly.interval;
  // For the pricing page's answer about annual billing
  app.locals.annualPrice = plans.format(yearly.amount, yearly.currency);
  // The public footer's currency menu, once more than USD is offered
  app.locals.currencyMenu = currencyMenu(plans);
  app.locals.cacheID = cacheID;
  // The public footer's "Updated …" (partials/footer.html)
  app.locals.updated = require("documentation/tools/last-commit");

  app.locals.cdnURL = config.cdn.origin;
  app.locals.cdn = cdnURLHelper({ cacheID, viewDirectory: VIEW_DIRECTORY });
};

// The offered currencies for the public footer's menu, and each one's
// prices for the elements marked data-price (partials/pricing-plan.html),
// which the footer's script swaps in. Null while USD is the only one.
function currencyMenu(plans) {
  const offered = plans.offeredCurrencies();

  if (offered.length < 2) return null;

  const prices = {};

  const currencies = offered.map((code) => {
    const month = plans.current("month", code);
    const year = plans.current("year", code);

    prices[code] = {
      month: plans.format(month.amount, code),
      year: plans.format(year.amount, code),
    };

    return { code, label: code.toUpperCase() };
  });

  return {
    currencies,
    // Inside a script element: no "<" may close it early
    prices: JSON.stringify(prices).replace(/</g, "\\u003c"),
  };
}
