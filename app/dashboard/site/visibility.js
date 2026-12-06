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
  signout: "Signed out everyone who entered the password",
  disable: "Turned off password protection",
  discover: "Saved Discover setting",
};

function page(req, res) {
  const isProtected = Blog.password.isProtected(req.blog);

  res.locals.title = "Visibility";
  res.render("dashboard/site/settings/settings-visibility", {
    isProtected,
    passwordMaxLength: Blog.password.MAX_LENGTH,
    discoverChecked: req.blog.includeInDiscover === true && !isProtected,
    discoverPluginClass:
      req.blog.includeInDiscover === true && !isProtected ? "checked" : "",
    // Change password stays open after its own error
    changeOpen: req.query.change === "1",
  });
}

function newPassword(body) {
  const password = typeof body.password === "string" ? body.password : "";
  const confirm = typeof body.confirm === "string" ? body.confirm : "";

  if (password === "") throw new Error("Enter a password");

  if (password.length > Blog.password.MAX_LENGTH)
    throw new Error(
      "Use a password of " + Blog.password.MAX_LENGTH + " characters or fewer"
    );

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
      let password;

      try {
        password = newPassword(body);
      } catch (err) {
        return res.message(
          back + (action === "change" ? "?change=1" : ""),
          err
        );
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
            "Discover is off while password protection is on. Turn off password protection to let your posts appear there."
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
