const client = require("../client");
const get = require("./get");
const dependentsKey = require("./key").dependents;

// The permalinks of the posts which already linked to a URL when an entry
// took it: a post imported before the one it links to, or a link written
// before its page. _backlinksToUpdate runs when the linking post is saved, and
// finds no entry at the URL then.
//
// A link's path is one of its post's dependencies, so the dependents set of
// the URL names the posts to check. It ignores case, and also holds posts
// which use the path for something else, hence the check of internalLinks.
module.exports = async function waitingBacklinks(blogID, entry) {
  const spellings = [entry.url, encodeURI(entry.url)];
  const keys = new Set(spellings.map((url) => dependentsKey(blogID, url)));
  const paths = new Set();

  for (const key of keys)
    for (const path of await client.sMembers(key)) paths.add(path);

  paths.delete(entry.path);

  const linking = await Promise.all(
    Array.from(paths, (path) => get(blogID, path))
  );

  return linking
    .filter(
      (other) =>
        other &&
        !other.deleted &&
        (other.internalLinks || []).some((link) => spellings.includes(link))
    )
    .map((other) => other.permalink || other.url)
    .filter(Boolean);
};
