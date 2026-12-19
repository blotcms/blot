const Template = require("../../../../models/template");
const extname = require("path").extname;
const isReadme = require("../../../../models/template/util/isReadme");

module.exports = async function (req, res, next) {
  try {
    if (req.params.viewSlug === "package.json") {
      const { views, template } = res.locals.getAllViews;

      req.view = res.locals.view = {
        content: Template.package.generate(req.blog.id, template, views),
        name: "package.json",
        nameEncoded: "package.json",
        isPackageJSON: true,
        editorMode: editorMode("package.json"),
      };

      return next();
    }

    // A failed read is the same as a missing view
    const view = await Template.getView(
      req.template.id,
      req.params.viewSlug
    ).catch(() => null);
    if (!view) return next(new Error("No view"));

    view.nameEncoded = encodeURIComponent(view.name);
    view.editorMode = editorMode(view.name);
    view.isPackageJSON = false;
    view.isReadme = isReadme(view.name);

    if (
      extname(view.name).toLowerCase() === ".html" &&
      res.locals.previewOrigin
    ) {
      Object.assign(view, previewUrls(view, res.locals.previewOrigin));
    }

    req.view = res.locals.view = view;
    next();
  } catch (err) {
    next(err);
  }
};

// HTML views can be opened on the template's preview host. Prefer a concrete
// URL when a view has multiple configured URL patterns: patterns containing
// parameters or wildcards (:, *, parentheses) can't be visited as-is, and
// protocol-relative paths (//) would leave the preview host.
function previewUrls(view, previewOrigin) {
  const configuredUrls = [
    ...(Array.isArray(view.urlPatterns) ? view.urlPatterns : []),
    ...(Array.isArray(view.url) ? view.url : [view.url]),
  ];
  const previewPath = configuredUrls.find(
    (url) =>
      typeof url === "string" &&
      url.startsWith("/") &&
      !url.startsWith("//") &&
      !/[:*()]/.test(url)
  );

  if (!previewPath) return {};

  const previewUrl = previewOrigin + previewPath;
  const join = previewUrl.includes("?") ? "&" : "?";

  return {
    previewUrl,
    outputUrl: previewUrl + join + "output=true",
    jsonUrl: previewUrl + join + "json=true",
  };
}

// Determine the mode for the
// text editor based on the file extension
function editorMode(name) {
  // A README is plain text, never Mustache (models/template/util/isReadme)
  if (isReadme(name)) return "text/plain";

  let mode = "htmlmixed";

  if (extname(name) === ".js") mode = "javascript";

  if (extname(name) === ".json") mode = "javascript";

  if (extname(name) === ".css") mode = "css";

  if (extname(name) === ".txt") mode = "text";

  if (extname(name) === ".rss") mode = "xml";

  if (extname(name) === ".xml") mode = "xml";

  return mode;
}
