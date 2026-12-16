var ensure = require("helper/ensure");

// A blog's client is empty (none) or the name of a client Blot has. The
// registry is required here, not at the top, since the clients need Blog.
module.exports = async function validateClient(blogID, client) {
  ensure(blogID, "string").and(client, "string");

  if (client === "") return client;

  var clients = require("clients");

  // Own keys only, so "constructor" and "__proto__" don't pass
  if (!Object.hasOwn(clients, client))
    throw new Error("Please select a client");

  return client;
};
