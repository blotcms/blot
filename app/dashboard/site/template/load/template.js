const config = require("../../../../config");
const Template = require("../../../../models/template");
const makeSlug = require("../../../../helper/makeSlug");

// A failed read is the same as no template
const getMetadata = (templateID) =>
  Template.getMetadata(templateID).then(
    (template) => template || null,
    () => null
  );

// The URL carries the suffix of the template's stored id. Look that exact id
// up first: makeID is not stable for names with non-ASCII letters (it slugs
// the already percent-encoded slug a second time, cutting it at 30 characters
// in between), so makeID(owner, slug) can name a different template than the
// one the URL belongs to. makeID stays as the fallback for slugs that are not
// an id suffix, such as a mixed-case or unencoded slug typed by hand.
const getTemplate = async (owner, slug) =>
  (await getMetadata(owner + ":" + slug)) ||
  (await getMetadata(Template.makeID(owner, slug)));

// /template and /template-folder mount the same router (see
// app/dashboard/site/index.js) — a template the blog has moved into its
// local editing folder is only ever reached at /template-folder/:slug, and
// /template/:slug shows the SITE-owned template it was forked from instead,
// even though both slugs otherwise resolve to the same template metadata.
// Without this, both mounts would show (and a POST would act on) whichever
// one the blog owns, since that's normally preferred — silently doing
// settings, delete, rename, reset, duplicate or install against the wrong
// one depending on which row in the sidebar happened to link where.
const loadTemplate = async (blogID, templateSlug, onFolderMount) => {
  const slug = makeSlug(templateSlug);
  const blogTemplate = await getTemplate(blogID, slug);
  const defaultTemplate = await getTemplate("SITE", slug);
  const hasFolderFork = !!(blogTemplate && blogTemplate.localEditing);

  if (onFolderMount) {
    // Nothing to show here without an actual folder copy; the caller
    // redirects to /template/:slug instead of falling through to it. Still
    // mark it a mirror of the SITE template it was forked from, same as any
    // other fork, so the settings page offers "Reset changes" rather than
    // "Delete" for it.
    if (!hasFolderFork) return null;
    if (defaultTemplate) blogTemplate.isMirror = true;
    return blogTemplate;
  }

  if (hasFolderFork && defaultTemplate) {
    // The blog's copy lives at /template-folder/:slug now; this URL shows
    // the SITE original it was forked from, not a mirror of the fork.
    return defaultTemplate;
  }

  if (blogTemplate && defaultTemplate) {
    // both templates exist, return the blog template
    // but mark it as a mirror template
    blogTemplate.isMirror = true;
    return blogTemplate;
  }

  if (blogTemplate) {
    return blogTemplate;
  }

  if (defaultTemplate) {
    return defaultTemplate;
  }

  return null;
};

module.exports = async function (req, res, next) {
  try {
    const slug = makeSlug(req.params.templateSlug);
    const onFolderMount = /\/template-folder$/.test(req.baseUrl);

    const template = await loadTemplate(req.blog.id, slug, onFolderMount);

    if (onFolderMount && !template) {
      const newBaseUrl = req.baseUrl.replace(/\/template-folder$/, "/template");
      return res.redirect(
        newBaseUrl + req.originalUrl.slice(req.baseUrl.length)
      );
    }

    const templateMissing = !template;

    const hydrated = template || {
      owner: req.blog.id,
      slug,
      id: Template.makeID(req.blog.id, slug),
      locals: {},
      partials: {},
      previewPath: "",
    };

    hydrated.owner = hydrated.owner || req.blog.id;
    // Never fall back to the raw URL parameter: it is decoded and
    // unsanitised, and the slug ends up unescaped in page attributes
    hydrated.slug = hydrated.id.split(":").slice(1).join(":") || slug || "";

    const nameSource = hydrated.slug;

    if (!hydrated.name) {
      hydrated.name = nameSource
        ? nameSource[0].toUpperCase() + nameSource.slice(1).replace(/-/g, " ")
        : "";
    }

    if (!hydrated.id) {
      hydrated.id = Template.makeID(req.blog.id, hydrated.slug);
    }

    hydrated.locals = hydrated.locals || {};
    hydrated.partials = hydrated.partials || {};
    hydrated.previewPath = hydrated.previewPath || "";
    hydrated.isMine = hydrated.owner === req.blog.id;

    // locally edited templates are identified by their folder name
    hydrated.displayName = hydrated.localEditing
      ? hydrated.slug
      : hydrated.name;

    hydrated.checked = hydrated.id === req.blog.template ? "checked" : "";

    res.locals.templateMissing = templateMissing;

    req.template = res.locals.template = hydrated;

    // Relative, and built from the encoded slug: the Host header and the
    // decoded param both end up unescaped in attributes ({{{base}}})
    res.locals.base = `${req.baseUrl}/${encodeURIComponent(
      req.params.templateSlug
    )}`;
    // used to filter messages sent from the iframe which contains a preview of the
    // template in the template editor, such that we only save the pages which are
    // part of the template.
    res.locals.previewOrigin = `https://preview-of${
      hydrated.owner === req.blog.id ? "-my" : ""
    }-${hydrated.slug}-on-${req.blog.handle}.${config.host}`;
    // the preview iframe defaults to the template origin; the client stores
    // the most recent path in localStorage and applies it on load

    res.locals.preview = res.locals.previewOrigin;

    // aria-current for the Settings and Code tabs, from whichever page sets
    // res.locals.selected, read when the page renders
    Object.defineProperty(res.locals, "currentPage", {
      enumerable: true,
      get() {
        const selected = res.locals.selected || {};
        return {
          settings: selected.settings ? 'aria-current="page"' : "",
          source: selected.source ? 'aria-current="page"' : "",
        };
      },
    });

    res.locals.breadcrumbs.add(hydrated.displayName, hydrated.slug);

    next();
  } catch (err) {
    console.error(err);
    next();
  }
};

module.exports.getTemplate = getTemplate;
