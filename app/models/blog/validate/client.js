const ensure = require("../../../helper/ensure");
const names = require("../../../clients/names");

// A blog's client is empty (none) or the name of a client Blot has code for,
// configured here or not, so a blog's record can name it anywhere
module.exports = async function validateClient(blogID, client) {
  ensure(blogID, "string").and(client, "string");

  if (client !== "" && !names.includes(client))
    throw new Error("Please select a client");

  return client;
};
