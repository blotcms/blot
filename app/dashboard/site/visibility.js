// Settings > Visibility (#3207): password protection, and whether the site's
// posts may appear on Discover. Every form on the page posts here with an
// action, and each answer is a redirect back with a message.
//
// N.B. In production this POST runs on green while the page you are
// redirected to renders on blue (see the note at the top of ./index.js).
// Blog.set purges the proxy's cache for the site's hosts, and the page reads
// the blog again, so nothing here depends on in-process state.

const Blog = require("models/blog");

const MESSAGES = {
  enable: "Turned on password protection",
  change: "Changed the password and signed out visitors",
  signout: "Signed out visitors",
  disable: "Turned off password protection",
  discover: "Saved Discover setting",
};

function page(req, res) {
  const isProtected = Blog.password.isProtected(req.blog);

  // Change password stays open after its own error. The flag lives in the
  // session because a message is only shown on the exact path it was sent
  // to, query string excluded (util/message.js).
  const changeFailed = !!req.session.visibilityChangeFailed;
  delete req.session.visibilityChangeFailed;

  res.locals.title = "Visibility";
  res.render("dashboard/site/settings/settings-visibility", {
    isProtected,
    passwordMaxLength: Blog.password.MAX_LENGTH,
    discoverChecked: req.blog.includeInDiscover === true && !isProtected,
    // The owner's choice, kept while protection is on and used again after
    discoverStored: req.blog.includeInDiscover === true,
    discoverPluginClass:
      req.blog.includeInDiscover === true && !isProtected ? "checked" : "",
    changeOpen: req.query.change === "1" || changeFailed,
  });
}

function newPassword(body) {
  const password = typeof body.password === "string" ? body.password : "";
  const confirm = typeof body.confirm === "string" ? body.confirm : "";

  if (password === "") throw new Error("Enter a password");

  if (password.length > Blog.password.MAX_LENGTH)
    throw new Error("Use " + Blog.password.MAX_LENGTH + " characters or fewer");

  if (password !== confirm) throw new Error("The two passwords don't match");

  return password;
}

async function save(req, res) {
  const back = res.locals.base + "/settings/visibility";
  const body = req.body || {};
  const action = body.action;
  const blogID = req.blog.id;
  const isProtected = Blog.password.isProtected(req.blog);

  try {
    if (action === "enable" || action === "change") {
      // A stale tab or a second submit must not replace the password, and
      // changing it must not turn protection on
      if ((action === "enable") === isProtected) return res.redirect(back);

      let password;

      try {
        password = newPassword(body);
      } catch (err) {
        if (action === "change") req.session.visibilityChangeFailed = true;
        return res.message(back, err);
      }

      await Blog.password.set(blogID, password);
    } else if (action === "signout") {
      if (!isProtected) return res.redirect(back);
      await Blog.password.signOutEveryone(blogID);
    } else if (action === "disable") {
      if (!isProtected) return res.redirect(back);
      await Blog.password.clear(blogID);
    } else if (action === "discover") {
      // Protected sites are left off Discover whatever this says, and the
      // page doesn't offer the choice, so a stale form can't change it
      if (isProtected)
        return res.message(
          back,
          new Error(
            "Your posts are kept off Discover while password protection is on."
          )
        );

      // The checkbox's hidden twin sends "off" when it's unticked
      const values = [].concat(body.includeInDiscover || []);
      const on = values.includes("on");

      await Blog.set(blogID, { includeInDiscover: on });
    } else {
      return res.redirect(back);
    }

    res.message(back, MESSAGES[action]);
  } catch (err) {
    res.message(back, err);
  }
}

module.exports = { page, save };
