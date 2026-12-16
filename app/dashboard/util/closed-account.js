const subscriptionLifecycle = require("../../models/user/subscriptionLifecycle");

// Where a closed account lands: its deletion date, a way to restart, an
// export link for each site, and a way to delete the account now
const PAGE = "/sites/account/export";

// A site's export, which every account Blot will delete must be able to
// reach until it is deleted, whether it closed or fell overdue
const EXPORT = /^\/sites\/[^/]+\/(settings\/)?export(\/|$)/;

// The rest of the dashboard a closed account may still use
const ALLOWED = [
  /^\/sites\/account\/export\/?$/,
  /^\/sites\/account\/subscription\/(restart|create|delete)(\/|$)/,
  /^\/sites\/account\/log-out\/?$/,
  /^\/sites\/account\/password\/set\/?$/,
  EXPORT,
];

function pathOf(req) {
  return String(req.originalUrl || "").split("?")[0];
}

// True for an account Blot closed because its subscription was cancelled
// and its paid period ended. Not one closed for an unpaid renewal (that can
// pay instead), one whose subscription an admin paused, or one disabled by
// hand: those still go to /sites/disabled.
function isClosed(user) {
  if (!user || !user.isDisabled) return false;
  if (user.subscription && user.subscription.pause_collection) return false;

  const details = subscriptionLifecycle.cancellationDetails(user);

  return Boolean(details.cancelled && details.periodEnded);
}

function allows(req) {
  const path = pathOf(req);
  return ALLOWED.some(function (pattern) {
    return pattern.test(path);
  });
}

function isExport(req) {
  return EXPORT.test(pathOf(req));
}

module.exports = {
  PAGE: PAGE,
  allows: allows,
  isClosed: isClosed,
  isExport: isExport,
};
