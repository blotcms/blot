const { getViewByURL } = require("../lib/models");

// URL patterns are stored in lowercase, their parameters' names included, so
// {{request.params.postName}} has to find the postname of /:postName
function anyCase(params) {
  const nameOf = (target, name) =>
    typeof name !== "string" || name in target ? name : name.toLowerCase();

  return new Proxy(params || {}, {
    get: (target, name) => target[nameOf(target, name)],
    has: (target, name) => nameOf(target, name) in target,
  });
}

module.exports = async function view(req, res, next) {
  try {
    const template = req?.blog?.template;

    if (!template) return next();

    // If you don't decode the URL here, you'll see issues
    // with URLs containing special characters e.g. %20 or %2F
    // We intentionally do minimal processing in getViewsByURL
    let url = req.url;
    try {
      url = decodeURIComponent(req.url);
    } catch (e) {
      url = req.url;
    }

    let { viewName, params } = await getViewByURL(template, url);

    // An encoded # or ? is part of the path, such as /topics/c%23, but once
    // decoded it reads as the end of it
    const path = req.url.split("?")[0];

    if (/%23|%3f/i.test(path)) {
      const kept = await getViewByURL(template, decodeKeeping(path));

      if (kept.viewName) {
        viewName = kept.viewName;
        params = restore(kept.params);
      }
    }

    if (!viewName) return next();

    // Overwrite the request params with the params parsed from the URL
    if (params) {
      req.params = params;
    }

    // expose the query and params to the view
    // DON'T set query directly because a lot of templates rely
    // on the previous mapping of req.query.q to res.locals.query
    res.locals.request = { query: req.query, params: anyCase(req.params) };

    // A folder view ({{#folder}}) whose path isn't a folder to show passes
    // the request on, so posts, folder files and the 404 page still answer
    // URLs its pattern also matches
    return res.renderView(viewName, function (err) {
      if (err && err.passOn) return next();
      return next(err);
    });
  } catch (err) {
    return next(err);
  }
};

// Stand in for an encoded # and ? while the path is matched. They are private
// use characters, since %23 could also be text in the path (written %2523).
const HASH = "\uE000";
const QUESTION_MARK = "\uE001";

// Decodes a path, apart from any # or ? in it
function decodeKeeping(path) {
  try {
    return decodeURIComponent(
      path.replace(/%23/g, HASH).replace(/%3f/gi, QUESTION_MARK)
    );
  } catch (e) {
    return path;
  }
}

// Puts the # and ? back in a view's params, which are strings, or lists of
// strings for a wildcard
function restore(params) {
  const decode = (value) =>
    typeof value === "string"
      ? value.replaceAll(HASH, "#").replaceAll(QUESTION_MARK, "?")
      : value;
  const restored = {};

  for (const name of Object.keys(params || {}))
    restored[name] = Array.isArray(params[name])
      ? params[name].map(decode)
      : decode(params[name]);

  return restored;
}
