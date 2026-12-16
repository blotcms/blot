const blogHosts = require("../../blog/lib/blogHosts");
const clfdate = require("../../helper/clfdate");

// folderAssets (build/plugins/folderAssets) bakes absolute URLs on the blog's
// own hosts (https://<host>/photo.jpg) into versioned CDN URLs at build time,
// which only works for the hosts the blog had then. When a handle or domain
// is added, entries that already link to the new host would keep the raw URL,
// so rebuild just those, found by scanning their stored HTML for the host.
//
// Blog.set records the new hosts with sync/pendingRebuilds, which runs this
// under the blog's folder lock, after the caller has its answer and again
// after a restart if a process was killed part way. Scanning every entry of
// a large blog is slow and nothing depends on the result (until the rebuild
// finishes these links keep the raw URL, which the origin serves). Running it
// twice is harmless: an entry already baked no longer mentions the host.

// The hosts the blog has now which `former` (the blog as it was before the
// change) didn't have, lowercased. None for a brand new blog (no former
// handle), which has no entries to rebuild.
function newHosts(blog, former) {
  if (!former || !former.handle || !blog || !blog.handle) return [];

  const formerHosts = blogHosts(former).map((host) => host.toLowerCase());

  return blogHosts(blog)
    .map((host) => host.toLowerCase())
    .filter((host) => formerHosts.indexOf(host) === -1);
}

function log(blogID) {
  console.log.apply(null, [
    clfdate(),
    blogID.slice(0, 12),
    "rebuildEntriesOnNewHosts:",
    ...Array.prototype.slice.call(arguments, 1),
  ]);
}

// Rebuilds the blog's entries whose HTML links to any of the hosts. The
// caller must hold the blog's folder lock.
async function rebuildEntriesLinkingTo(blogID, hosts) {
  // Lazy: these modules require models/blog, which requires this module.
  const Blog = require(".");
  const Entries = require("../entries");
  const Entry = require("../entry");
  const rebuildEntry = require("../../sync/update/rebuildEntry");

  hosts = hosts.map((host) => host.toLowerCase());

  const blog = await Blog.get({ id: blogID });

  if (!blog || !blog.handle || !hosts.length) return;

  const paths = [];

  await Entries.each(blogID, async function (entry) {
    if (!entry.deleted && mentionsHost(entry.html, hosts))
      paths.push(entry.path);

    await new Promise((resolve) => setImmediate(resolve));
  });

  if (!paths.length) return;

  log(blogID, "Rebuilding", paths.length, "entries linking to", hosts);

  let rebuilt = 0;

  for (const path of paths) {
    // Read again: a sync may have rebuilt or removed it since the scan.
    // A failed read is the same as no entry
    const entry = await Entry.get(blogID, path).catch(() => undefined);

    if (!entry || entry.deleted) continue;

    try {
      await rebuildEntry(blog, entry);
      rebuilt++;
    } catch (err) {
      log(blogID, "Error rebuilding", path, err);
    }
  }

  if (!rebuilt) return;

  // Same as the end of a sync: render caches are keyed on cacheID.
  try {
    await Blog.set(blogID, { cacheID: Date.now() });
  } catch (err) {
    log(blogID, "Error updating cacheID", err);
  }

  log(blogID, "Rebuilt", rebuilt, "entries");
}

module.exports = { newHosts, rebuildEntriesLinkingTo };

function mentionsHost(html, hosts) {
  if (typeof html !== "string") return false;

  const lower = html.toLowerCase();

  return hosts.some((host) => lower.indexOf("//" + host) > -1);
}
