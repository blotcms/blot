const type = require("../../helper/type");
const store404 = require("../../models/404").set;
const config = require("../../config");
const path = require("path");
const clfdate = require("../../helper/clfdate");
const { redisUnavailableHandler } = require("../../helper/redisUnavailable");
const { checkRedirect } = require("../lib/models");
const { NOT_FOUND_LOCALS } = require("../lib/pageNotFound");

const VIEW_DIR = path.resolve(__dirname + "/../../views");

// Express 5 refuses an absolute path with a dot directory anywhere in it
// (such as a checkout inside .claude/worktrees) unless told to allow them
const ALLOW_DOTFILES = { dotfiles: "allow" };

// A 404 on a template without an error.html of its own: a plain page, not an
// error. Other errors keep the bad-render page below, which says the template
// is at fault.
function isMissingErrorView(err) {
  return !!err && err.code === "NO_VIEW" && err.view === "error.html";
}

// A template need not have these. Without one its page doesn't exist, which is
// not a fault in the template.
const OPTIONAL_VIEWS = ["tagged.html", "search.html"];

function isMissingOptionalView(err) {
  return !!err && err.code === "NO_VIEW" && OPTIONAL_VIEWS.includes(err.view);
}

function sendNotFoundPage(res) {
  res.status(404);
  res.sendFile(VIEW_DIR + "/error-404.html", ALLOW_DOTFILES);
}

module.exports = function register(blog) {
  // Redirects
  blog.use(async function (req, res, next) {
    try {
      const redirect = await checkRedirect(req.blog.id, req.url);

      // Nothing in the user's setup matches this
      // URL so continue to the next middleware
      if (!redirect) return next();

      // It matched a redirect but since we don't
      // want an infinite redirect loop we continue
      if (redirect === req.url) return next();

      // By default, res.redirect returns a 302 status
      // code (temporary) rather than 301 (permanent)
      res.redirect(301, redirect);
    } catch (err) {
      return next(err);
    }
  });

  // A feed address from another platform: on to this site's feed
  blog.use(require("./feedAliases"));

  // 404s
  function notFound(req, res, next) {
    res.locals.error = { ...NOT_FOUND_LOCALS };

    res.status(404);
    res.renderView("error.html", function (err) {
      if (isMissingErrorView(err)) return sendNotFoundPage(res);
      next(err);
    });

    // We expose these to the user. Nothing waits for it and a failure to
    // record the URL is ignored, as it always was
    store404(req.blog.id, req.url).catch(function () {});
  }

  blog.use(notFound);

  // Redis unreachable: 503 and a generic page, not a template error
  blog.use(redisUnavailableHandler);

  // Errors
  blog.use(function (err, req, res, next) {
    // This reponse was partially finished
    // end it now and get over it...
    if (res.headersSent) return res.end();

    // Monit requests localhost/health to determine whether
    // to attempt to restart Blot's node Blot. If you remove
    // this, change monit.rc too. This middleware must come
    // before the blog middleware, since there is no blog with
    // the host 'localhost' and hence returns a 404, bad!
    if (err.code === "ENOENT" && req.hostname === "localhost") {
      return next();
    }

    // Blog does not exist...
    if (err.code === "ENOENT") {
      res.status(404);

      if (req.hostname.endsWith(config.host)) {
        res.sendFile(VIEW_DIR + "/error-no-blog.html", ALLOW_DOTFILES);
      } else {
        res.sendFile(VIEW_DIR + "/error-almost-connected.html", ALLOW_DOTFILES);
      }

      return;
    }

    // A listing page past the last one: the same page as any unknown URL
    // If the template can't render it (say it has no error.html), carry on
    // without the error, as the catch-all 404 does, rather than to the
    // bad-render handler below
    if (err.pageNotFound || isMissingOptionalView(err))
      return notFound(req, res, () => next());

    // A route that rendered error.html itself (search.js's 404) on a
    // template without one
    if (isMissingErrorView(err) && res.statusCode === 404)
      return sendNotFoundPage(res);

    let status = 400;

    if (err.status && type(err.status, "number")) status = err.status;

    console.log(
      clfdate(),
      req.headers["x-request-id"] && req.headers["x-request-id"],
      "Template error:",
      err
    );

    res.locals.error = {
      title: "Error",
      message: "",
      status: err.status,
    };

    res.renderViewToString("error.html").then(
      function (output) {
        // No template to render the error page with
        if (output === null) return next();

        res.status(status || 400);
        res.send(output);
      },
      function (renderErr) {
        if (isMissingErrorView(renderErr) && status === 404)
          return sendNotFoundPage(res);
        next(renderErr);
      }
    );
  });

  // There was an issue with renderView
  blog.use(function (err, req, res, next) {
    if (res.headersSent) return res.end();

    res.status(400);
    res.sendFile(VIEW_DIR + "/error-bad-render.html", ALLOW_DOTFILES);
  });
};
