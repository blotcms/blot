// Settings > Visibility (#3207): one password for the whole site, and whether
// its posts may appear on Discover. Both forms post here with an action, and
// each answer is a redirect back with a message.
//
// N.B. In production this POST runs on green while the page you are
// redirected to renders on blue (see the note at the top of ./index.js).
// Blog.set purges the proxy's cache for the site's hosts, and the page reads
// the blog again, so nothing here depends on in-process state.

const Blog = require("models/blog");

function page(req, res) {
  const isProtected = Blog.password.isProtected(req.blog);
  const discover = req.blog.includeInDiscover === true;

  res.locals.title = "Visibility";
  res.render("dashboard/site/settings/settings-visibility", {
    isProtected,
    passwordMaxLength: Blog.password.MAX_LENGTH,
    // The owner's choice is kept while the site is protected, and used again
    // when protection is turned off
    discoverStored: discover,
    discoverChecked: discover && !isProtected,
    discoverPluginClass: discover && !isProtected ? "checked" : "",
  });
}

async function save(req, res) {
  const back = res.locals.base + "/settings/visibility";
  const body = req.body || {};
  const blogID = req.blog.id;
  const isProtected = Blog.password.isProtected(req.blog);

  try {
    if (body.action === "password") {
      // Rejects an empty or overlong password with a message to show
      await Blog.password.set(blogID, body.password);
      return res.message(
        back,
        isProtected ? "Changed the password" : "Turned on password protection"
      );
    }

    if (body.action === "disable") {
      await Blog.password.clear(blogID);
      return res.message(back, "Turned off password protection");
    }

    if (body.action === "discover") {
      // Protected sites are left off Discover whatever this says
      if (isProtected) return res.redirect(back);

      // The checkbox's hidden twin sends "off" when it's unticked
      const on = [].concat(body.includeInDiscover || []).includes("on");

      await Blog.set(blogID, { includeInDiscover: on });
      return res.message(back, "Saved Discover setting");
    }

    res.redirect(back);
  } catch (err) {
    res.message(back, err);
  }
}

module.exports = { page, save };
