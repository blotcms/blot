const BackupDomain = require("./util/backupDomain");
const config = require("../../config");
const flush = require("../../helper/flushProxies");
const debug = require("debug")("blot:blog:flushCache");
const get = require("./get");
const cdnSpike = require("../../helper/cdnSpike");
const cdnLifecycle = require("../../helper/cdnSpike/lifecycle");

// This empties the cache for a blog by emptying the cache
// for its Blot subdomain and its custom domain, if one is set.
// You can optionally pass the former state of the blog to ensure that the
// cache directories for old domains and blot subdomains are flushed too.
module.exports = async function flushCache(blogID, former = {}) {
  const blogHosts = [];
  const affectedHosts = [];

  const blog = await get({ id: blogID });

  if (blog.domain) {
    blogHosts.push(blog.domain);
    affectedHosts.push(blog.domain);
    blogHosts.push(BackupDomain(blog.domain));
    affectedHosts.push(BackupDomain(blog.domain));
  }

  if (blog.handle) {
    blogHosts.push(blog.handle + "." + config.host);
    affectedHosts.push(blog.handle + "." + config.host);
  }

  if (former.handle && former.handle !== blog.handle) {
    affectedHosts.push(former.handle + "." + config.host);
  }

  if (former.domain && former.domain !== blog.domain) {
    affectedHosts.push(former.domain);
    affectedHosts.push(BackupDomain(former.domain));
  }

  // The CDN prototype's origin-only host (#3259) is cached like any other,
  // and a change to the site starts or extends a run of its publish steps.
  // The run stages the origin-only host once the site has been quiet for a
  // moment, so the purge counts as a change too: staging must never crawl
  // what the proxy cached before it
  const spike = blog.handle
    ? await cdnSpike.site(blogID).catch(() => null)
    : null;
  if (spike) {
    affectedHosts.push(cdnSpike.originHost(blog.handle));
    if (former.handle && former.handle !== blog.handle)
      affectedHosts.push(cdnSpike.originHost(former.handle));
    cdnSpike.pulse(blogID, "change");
  }

  // A site the CDN serves leaves it when it is disabled or its domain
  // changes, and skips it while it has a password
  await cdnLifecycle.check(blogID, former);

  // We make sure to empty cache directories when deleting a blog
  // This can be done in the background since it's not critical
  if (affectedHosts.length) {
    debug("blog.flushCache: hosts", affectedHosts);
    flush(affectedHosts)
      .then(() => {
        debug("blog.flushCache: directories flushed for:", affectedHosts);
      })
      .catch((error) => {
        console.error("blog.flushCache: flushing cache directories:", error);
      })
      .then(() => {
        if (spike) cdnSpike.pulse(blogID, "change");
      });
  } else {
    debug("blog.flushCache: no cache directories to flush for blog", blogID);
  }
};
