// The pane and finder windows' stylesheets (build/css.js) were most of the
// docs CSS, and a page waits for every stylesheet in its head before it
// draws. head.html links both on every public page; this drops each link
// from a page whose markup has none of its windows, so pricing, contact,
// about and the like wait only for the bundle. A page this misses keeps the
// links, which costs bytes but never styling.
//
// A window inside a <template> doesn't count: it isn't drawn with the page,
// and the script that puts it in place loads the stylesheet first (the
// video thumbnail, partials/video-thumbnail.html).
//
// It wraps res.render for the documentation's routes, with or without a
// callback, so it sees each page's finished HTML.
const LINK = /<link [^>]*data-windows-stylesheet="(\w+)"[^>]*>\n?/g;

// A window's root element, by its class: <figure class="pane" ...> or
// <div class="finder window ...">
const TEMPLATE = /<template[\s>][\s\S]*?<\/template>/g;

const WINDOW = {
  pane: /\sclass="(?:[^"]*\s)?pane[\s"]/,
  finder: /\sclass="(?:[^"]*\s)?finder[\s"]/,
};

function strip(html) {
  if (typeof html !== "string") return html;

  return html.replace(LINK, (link, kind, offset) => {
    const window = WINDOW[kind];
    // Only the body, after the link, can hold a window
    const body = html.slice(offset + link.length).replace(TEMPLATE, "");
    if (!window || window.test(body)) return link;
    return "";
  });
}

module.exports = function windowsStylesheet(req, res, next) {
  const render = res.render;

  res.render = function (view, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }

    render.call(res, view, options, (err, html) => {
      if (callback) return callback(err, err ? html : strip(html));
      if (err) return req.next(err);
      res.send(strip(html));
    });
  };

  next();
};

module.exports.strip = strip;
