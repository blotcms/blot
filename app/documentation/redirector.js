const Express = require("express");
const redirector = new Express.Router();

const internal = {
  "/dashboard": "/sites",
  "/account": "/sites/account",
  "/settings": "/sites/default",
  "/log-in": "/sites/log-in",
  "/sign-up": "/sites/sign-up",
  "/notes": "/about",
  "/about/news": "/updates",
  // The Updates page was at /news, and the newsletter's confirm and
  // cancel links in sent emails point under it
  "/news": "/updates",
  // Source code is one of the About pages
  "/source-code": "/about/source-code",
  // Marketing's notes are now part of Business
  "/about/marketing": "/about/business",
  "/help": "/how",
  "/how/drafts": "/how/sub-folders/drafts",
  "/how/pages": "/how/sub-folders/pages",
  "/how/import": "/how/configure/import",
  "/how/configure/import/are.na": "/how/configure/import/arena",
  "/how/configure/import/aredotna": "/how/configure/import/arena",
  "/how/tags": "/how/metadata#tags",
  // The formatting guides are sections of the file guides, and Math is
  // its own page beside Files. These come before "/how/formatting", which
  // would otherwise match them first.
  "/how/formatting/wikilinks": "/how/files/markdown#wikilinks",
  "/how/formatting/embedding": "/how/files/markdown#embedding",
  "/how/formatting/layout-tags": "/how/files/markdown#layout",
  "/how/formatting/citations": "/how/files/markdown#citations",
  "/how/formatting/math": "/how/math",
  "/how/formatting/tex": "/how/math",
  "/how/files/embedding": "/how/files/markdown#embedding",
  "/how/files/citations": "/how/files/markdown#citations",
  "/how/files/tex": "/how/math",
  "/how/files/wikilinks": "/how/files/markdown#wikilinks",
  "/how/files/layout-tags": "/how/files/markdown#layout",
  "/how/posts/embedding": "/how/files/markdown#embedding",
  "/how/posts/citations": "/how/files/markdown#citations",
  "/how/posts/wikilinks": "/how/files/markdown#wikilinks",
  "/how/posts/layout-tags": "/how/files/markdown#layout",
  // Old pages under /how/posts, before "/how/posts" itself, which would
  // otherwise match them first and send them to /how/files/...
  "/how/posts/tex": "/how/math",
  "/how/posts/text-and-markdown": "/how/files/markdown",
  "/how/posts/domain": "/how/configure/domain",
  "/how/posts/comments": "/how/configure/comments",
  "/how/posts/drafts": "/how/sub-folders/drafts",
  "/how/posts/pages": "/how/sub-folders/pages",
  "/how/posts/metadata": "/how/metadata",
  "/how/posts": "/how/files",
  "/about/contact": "/contact",
  "/about/programming": "/about/engineering",
  "/about/notes/business/unlimited-bandwidth": "/about/business",
  "/about/notes/business/technique": "/about/business",
  "/about/notes/programming/technique": "/about/engineering#tools",
  "/about/notes/design/technique": "/about/design#tools",
  "/about/notes/business/project-management": "/about/business",
  "/about/notes/design/aesthetic": "/about/design",
  "/about/notes/design/irritating-websites": "/about/design",
  "/developers/support": "/contact",
  "/source": "/about/source-code",
  "/metadata": "/how/metadata",
  "/publishing": "/how",
  "/404s": "/how/configure/redirects",
  "/howto": "/how",
  "/support": "/contact",
  "/feedback": "/contact",
  "/templates/diary": "/templates/blog",
  "/templates/essay": "/templates/portfolio",
  "/templates/picture": "/templates/album",
  "/templates/scrapbook": "/templates",
  "/templates/for-blogging": "/templates/for-writing",
  "/templates/for-organizations": "/templates",
  "/templates/for-editorial": "/templates/for-writing",
  "/templates/for-notes": "/templates/for-research",
  "/templates/for-documentation": "/templates/for-research",
  // Categories retired when Templates was realigned to mirror the
  // Examples audience filters (Writing/Art/Research/Photography/Design).
  "/templates/for-portfolio": "/templates/for-images",
  "/templates/for-publication": "/templates/for-writing",
  "/templates/for-archive": "/templates/for-images",
  "/templates/for-personal": "/templates",
  "/templates/for-organization": "/templates",
  // Art and Photography merged into Images; Design retired (its templates
  // are under All)
  "/templates/for-art": "/templates/for-images",
  "/templates/for-photography": "/templates/for-images",
  "/templates/for-design": "/templates",
  "/templates/developers/guides": "/developers/guides",
  "/templates/developers/reference/blog": "/developers/reference",
  "/templates/developers/reference/lists": "/developers/reference",
  "/templates/developers/reference/helper-functions": "/developers/reference",
  "/templates/developers/reference/entry": "/developers/reference",
  "/templates/developers/reference/date-tokens": "/developers/reference",
  "/templates/developers/rendering-templates":
    "/developers/guides/how-blot-works",
  "/templates/developers/how-blot-works": "/developers/guides/how-blot-works",
  "/about/notes/programming/development-environment":
    "/developers/guides/set-up-development-environment",
  "/how/templates": "/templates",
  "/how/dates": "/how/metadata#date",
  "/developers/dashboard-controls": "/developers/guides/dashboard-controls",
  "/developers/documentation": "/developers",
  "/templates/developers/tutorials/json-feed": "/developers/guides",
  "/developers/tutorials": "/developers/guides",
  "/developers/tutorials/mustache": "/developers/guides/mustache",
  "/developers/tutorials/custom-metadata": "/developers/guides/custom-metadata",
  "/developers/tutorials/thumbnails": "/developers/guides/thumbnails",
  "/developers/tutorials/dashboard-controls":
    "/developers/guides/dashboard-controls",
  "/developers/tutorials/seo-social-meta-tags":
    "/developers/guides/seo-social-meta-tags",
  "/developers/tutorials/how-blot-works": "/developers/guides/how-blot-works",
  "/developers/tutorials/convert-jekyll-template":
    "/developers/guides/convert-jekyll-template",
  "/developers/tutorials/convert-jekyll-template/converting-jekyll-theme":
    "/developers/guides/convert-jekyll-template/converting-jekyll-theme",
  "/developers/tutorials/set-up-development-environment":
    "/developers/guides/set-up-development-environment",
  "/developers/guides/set-up-development-environment":
    "/developers/guides/run-blot-locally",
  "/templates/developers/tutorials/custom-metadata":
    "/developers/guides/custom-metadata",
  "/templates/developers": "/developers",
  "/how/guides": "/how/files",
  "/how/clients": "/how/sync",
  "/how/publishing-with-blot": "/how",
  "/how/configure/urls": "/how/configure/link-format",
  "/how/configuring": "/how/configure",
  "/how/formatting": "/how/files",
  "/how/format": "/how/files",
  "/formatting": "/how/files",
  "/redirects": "/how/configure/redirects",
  "/configuring": "/how/configure",
  "/tools": "/how/tools",
  // About's pages that became sections of their index page
  "/about/engineering/tools": "/about/engineering#tools",
  "/about/engineering/mistakes": "/about/engineering#mistakes",
  "/about/design/tools": "/about/design#tools",
  "/about/design/lessons": "/about/design#lessons",
  "/about/design/templates": "/about/design#templates",
  "/about/business/running-costs": "/about/business#running-costs",
  "/about/tools": "/about/business#tools",
  "/about/history": "/about#history",
  // Last, after the old notes above: the notes moved from /about/notes/...
  // to /about/...
  "/about/notes": "/about",
};

const external = {
  "/typeset": "https://typeset.lllllllllllllllll.com/",
  "/status": "https://status.blot.im",
};

Object.keys(internal).forEach((from) => {
  redirector.use(from, function (req, res) {
    // A target's #fragment goes after the rest of the old URL (its
    // query), so /how/formatting/citations?x=1 reaches
    // /how/files/markdown?x=1#citations
    const [to, fragment] = internal[from].split("#");
    let redirect = req.originalUrl.replace(from, to);
    if (fragment) redirect += "#" + fragment;
    // By default, res.redirect returns a 302 status
    // code (temporary) rather than 301 (permanent)
    res.redirect(301, redirect);
  });
});

Object.keys(external).forEach((from) => {
  redirector.use(from, function (req, res) {
    // By default, res.redirect returns a 302 status
    // code (temporary) rather than 301 (permanent)
    res.redirect(301, external[from]);
  });
});

module.exports = redirector;
