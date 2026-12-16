const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");

async function drop(blogID, from) {
  ensure(blogID, "string").and(from, "string");

  const redirects = key.redirects(blogID);
  const fromKey = key.redirect(blogID, from);

  await client.zRem(redirects, from);
  await client.del(fromKey);
}

module.exports = drop;
