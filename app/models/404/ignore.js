const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");

// Resolves to the number of URLs added
async function ignore(blogID, url) {
  ensure(blogID, "string").and(url, "string");

  const ignoreKey = key.ignore(blogID);

  ensure(ignoreKey, "string");

  return await client.sAdd(ignoreKey, url);
}

module.exports = ignore;
