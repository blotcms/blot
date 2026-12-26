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

    const { viewName, params } = await getViewByURL(template, url);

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
