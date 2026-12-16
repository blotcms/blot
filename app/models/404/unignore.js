const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");

// Resolves to the number of URLs removed
async function unignore(blogID, url) {
  ensure(blogID, "string").and(url, "string");

  const ignoreKey = key.ignore(blogID);

  ensure(ignoreKey, "string");

  return await client.sRem(ignoreKey, url);
}

module.exports = unignore;
