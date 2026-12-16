const getView = require("./getView");
const ensure = require("../../helper/ensure");
const getPartials = require("./getPartials");
const parseTemplate = require("./parseTemplate");
const mergeRetrieve = require("./util/mergeRetrieve");
const hardenProjectedRetrieve = require("./util/hardenProjectedRetrieve");
const referencedIdentifiers = require("./util/referencedIdentifiers");
const { wrapFolderLinks } = require("./util/resolveFolderLinks");
const blogHosts = require("../../blog/lib/blogHosts");
const mime = require("mime-types");
const isReadme = require("./util/isReadme");

// This method is used to retrieve the locals,
// partials and missing locals for a given view, and whether it uses backlinks.
// Uncached: Template.getFullView is ./fullViewCache, which calls this.
module.exports = async function getFullView(blogID, templateID, viewName) {
  ensure(blogID, "string").and(templateID, "string").and(viewName, "string");

  let view;

  try {
    view = await getView(templateID, viewName);
  } catch (err) {
    // A view the template doesn't have, such as error.html, resolves to null
    // like a README, so the answer is cached and the caller decides what to do
    if (err.message && err.message.indexOf("No view:") === 0) return null;
    throw err;
  }

  // A README is never rendered (util/isReadme). Checked on the view found,
  // since a name without an extension can find readme.html
  if (!view || isReadme(view.name)) return null;

  // View has:
  //
  // - content (string) of the template view
  // - retrieve (object) locals embedded in the view
  //                     which need to be fetched.
  // - partials (object) partials in view

  const partialContexts = parseTemplate.getPartialContexts(
    view.content || "",
    ""
  );

  const wrapOptions = await folderLinkOptions(blogID, templateID);

  const partialsResult = await getPartials(
    blogID,
    templateID,
    view.partials,
    partialContexts,
    "",
    wrapOptions
  );

  const allPartials = partialsResult.allPartials;
  const retrieveFromPartials = partialsResult.retrieve;

  // allPartials (object) viewname : viewcontent

  // Now we've fetched the partials we need to
  // append the missing locals in the partials...
  mergeRetrieve(view.retrieve, retrieveFromPartials);

  // Backstop: never let projection drop a heavy entry field that is
  // referenced anywhere in the assembled view + partials bundle.
  hardenProjectedRetrieve(view.retrieve, view.content, allPartials);

  // Whether anything in the bundle can render entries' backlinks;
  // when not, rendering skips resolving them (blog/render/load).
  const usesBacklinks = referencedIdentifiers(view.content, allPartials).has(
    "backlinks"
  );

  // The render source: on the blog's own template, literal links to
  // files in its folder are wrapped in {{#cdn}} (see
  // util/resolveFolderLinks), and the targets added to retrieve.cdn
  // so the helper is loaded. view.content, which everything above
  // analyses, is left as the author wrote it.
  let source = view.content;

  if (wrapOptions) {
    const wrapped = wrapFolderLinks(
      view.content,
      Object.assign({ viewName: view.name }, wrapOptions)
    );

    source = wrapped.content;

    if (wrapped.targets.length)
      view.retrieve = mergeRetrieve(view.retrieve, {
        cdn: wrapped.targets,
      });
  }

  return [
    view.locals,
    allPartials,
    view.retrieve,
    mime.lookup(view.name) || "text/html",
    source,
    usesBacklinks,
    // For pagination URLs (blog/lib/paginationURLs)
    view.urlPatterns || (view.url ? [view.url] : []),
  ];
};

// Folder links are only wrapped when the blog rendering the view owns the
// template (template IDs are "<owner>:<slug>"): the CDN manifest resolves
// them against the owner's folder. SITE templates render for many blogs and
// are never wrapped. Resolves with the wrapping options (the blog's
// current hosts, see blog/lib/blogHosts), or null not to wrap.
//
// This runs once per view per blog and template cacheID in each process
// (./fullViewCache), so this lookup and the wrapping don't run
// on every request. A new handle or domain bumps the cacheID (models/blog/set).
async function folderLinkOptions(blogID, templateID) {
  if (templateID.indexOf(blogID + ":") !== 0) return null;

  // Required here to avoid a dependency loop
  const Blog = require("../blog");

  const blog = await Blog.get({ id: blogID });

  if (!blog || !blog.handle) return null;

  return { hosts: blogHosts(blog) };
}
