// A redirect target from a form, kept on this site: a path starting with a
// single "/" (not "//" or "/\", which browsers treat as another host), or an
// absolute URL on the dashboard's own host (the template editor's base).
// Anything else gives the fallback.
const safeThen = require("dashboard/log-in/safeThen");

module.exports = function safeRedirect(target, fallback, host) {
  if (typeof target !== "string") return fallback;

  // safeThen also rejects tabs, newlines, backslashes and encoded slashes
  // (a plain space is fine in a folder name)
  const path = target.replace(/ /g, "%20");
  if (path.startsWith("/") && safeThen(path) === path) return target;

  if (host && /^https?:\/\//i.test(target)) {
    try {
      if (new URL(target).hostname === host) return target;
    } catch (e) {
      // not a URL
    }
  }

  return fallback;
};
