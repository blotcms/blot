// Every dashboard page's <title> is its breadcrumb trail, read backwards,
// then Blot, all joined with " - " as on the public site: "Reset - Sync -
// David - Blot". The leading Sites goes when there's more to say ("David -
// Blot"); a page with no trail keeps the title it renders with ("Create
// site - Blot").
const SEPARATOR = " - ";

module.exports = function (req, res, next) {
  const render = res.render;

  res.render = function (view, options, callback) {
    const opts = typeof options === "object" && options ? options : null;
    let parts = (res.locals.breadcrumbs || []).map((crumb) => crumb.label);

    // The title the page renders with, for its <h1>
    const heading = (opts && opts.title) || res.locals.title;

    if (parts.length > 1 && parts[0] === "Sites") parts = parts.slice(1);

    if (!parts.length && heading) parts = [heading];

    const title = parts.reverse().concat("Blot").join(SEPARATOR);

    res.locals.title = title;
    res.locals.heading = heading;
    res.locals.hide_title_suffix = true;
    if (opts) {
      opts.title = title;
      opts.heading = heading;
      opts.hide_title_suffix = true;
    }

    return render.call(this, view, options, callback);
  };

  next();
};
