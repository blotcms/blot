const client = require("../../client");
const key = require("../key");
const makeID = require("./makeID");

// The id of owner's template that a name or slug refers to. A slug taken from
// a URL is already the suffix of a stored id, and makeID is not stable for it
// when the name has non-ASCII letters (it slugs twice with a 30-character cut
// between), so an id the owner has under that exact suffix wins. Anything
// else, such as a name, goes through makeID as it always did.
module.exports = async function resolveID(owner, name) {
  const exact = owner + ":" + name;

  if (await client.sIsMember(key.blogTemplates(owner), exact)) return exact;

  return makeID(owner, name);
};
