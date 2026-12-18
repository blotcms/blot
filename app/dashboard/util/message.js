const { join } = require("path");
const pathNormalizer = require("../../helper/pathNormalizer");
const normalize = (path) => pathNormalizer(path).toLowerCase();
const type = require("../../helper/type");
const safeRedirect = require("./safe-redirect");

function middleware(req, res, next) {
  // Expose a valid message to the view
  if (req.session.message) {
    const currentURL = req.baseUrl ? join(req.baseUrl, req.path) : req.path;

    if (normalize(req.session.message.url) === normalize(currentURL)) {
      res.locals.message = req.session.message;
    }

    if (req.session.message.error) {
      res.status(400);
    }

    delete req.session.message;
  }

  res.message = function (value, message) {
    let url = join(req.baseUrl || "", req.path);
    let text = "";
    let error = false;

    // res.message('/path', new Error('hey'));
    if (message instanceof Error) {
      url = value;
      text = message.message || "Error";
      error = true;
      // res.message('/path', 'Success!')
    } else if (typeof message === "string") {
      url = value;
      text = message;
      // res.message('Success!')
    } else if (message === undefined && typeof value === "string") {
      text = value;
      // res.message(new Error('X'))
    } else if (message === undefined && value instanceof Error) {
      text = message.message || "Error";
      error = true;
    }

    // The address may come from a form's redirect field
    url = safeRedirect(url, join(req.baseUrl || "", req.path), req.hostname);

    req.session.message = {
      text,
      error,
      url,
    };

    res.redirect(url);
  };

  next();
}

function errorHandler(err, req, res, next) {
  // Signed out: res.message isn't set up yet (it comes after
  // require-authentication), so leave it to the handler that redirects to
  // log in
  if ((err && err.message === "NOUSER") || !req.body) {
    return next(err);
  }

  const redirect = req.body.redirect || req.baseUrl + req.path;
  let message;

  // this should not be an object but I made
  // some bad decisions in the past. eventually
  // fix blog.set...
  if (err && typeof err.message === "string" && err.message) {
    message = err.message;
  } else if (type(err, "object")) {
    for (const i in err) if (type(err[i], "string") && err[i]) message = err[i];
  }

  message = message || "Error";

  // if this is a post request then redirect to it with a message
  // otherwise just display the error on the current page
  // if you don't check this you can get stuck in a redirect loop
  if (req.method.toLowerCase() === "post") {
    return res.message(redirect, new Error(message));
  }

  next(err);
}

module.exports = { middleware, errorHandler };
