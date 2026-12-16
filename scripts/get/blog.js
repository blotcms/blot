const User = require("../../app/models/user");
const Blog = require("../../app/models/blog");
const parseUrl = require("url").parse;

// A failed lookup has always counted as "no match" here, so its error is
// dropped rather than failing the whole lookup
async function ignoreErrors(lookup) {
  try {
    return await lookup();
  } catch (err) {
    return undefined;
  }
}

async function getByPrefix(identifier) {
  const blogIDS = await Blog.getAllIDs();
  const id = blogIDS.filter((id) => id.indexOf(identifier) === 0)[0];
  if (!id) throw new Error("no blog");
  return Blog.get({ id });
}

async function find(identifier) {
  let domain;

  const handle = identifier;

  const identifierWithoutTrailingSlash = (identifier || "").replace(/\/+$/, "");
  const identifierForParsing = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(
    identifierWithoutTrailingSlash
  )
    ? identifierWithoutTrailingSlash
    : "https://" + identifierWithoutTrailingSlash;

  try {
    const parsed = parseUrl(identifierForParsing.toLowerCase());

    if (parsed && parsed.host) {
      // Map 'preview.default.foo.blot.im' -> 'foo.blot.im'
      if (parsed.host.indexOf("preview.") === 0)
        domain = parsed.host.split(".").slice(-3).join(".");
      else domain = parsed.host;
    }
  } catch (e) {}

  if (!domain) domain = identifierWithoutTrailingSlash.toLowerCase();

  const blogFromID = await ignoreErrors(() => Blog.get({ id: identifier }));
  const blogFromDomain = await ignoreErrors(() => Blog.get({ domain: domain }));
  const blogFromHandle = await ignoreErrors(() => Blog.get({ handle: handle }));
  const blogByPrefix = await ignoreErrors(() => getByPrefix(identifier));

  if (!blogFromDomain && !blogFromHandle && !blogFromID && !blogByPrefix)
    throw new Error("No blog");

  const blog = blogFromID || blogFromHandle || blogFromDomain || blogByPrefix;

  const user = await User.getById(blog.owner);
  if (!user) throw new Error("No user");

  const url = await require("../blog/access")(blog.handle);

  return { user, blog, url };
}

// Takes a URL or handle and resolves { user, blog, url }, where url is a
// one-time dashboard log-in link. Throws if there is no such blog or user.
module.exports = find;
