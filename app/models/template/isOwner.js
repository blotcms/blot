const key = require("./key");
const client = require("models/client");

module.exports = async function isOwner(owner, id) {
  const isMember = await client.sIsMember(key.blogTemplates(owner), id);

  return !!isMember;
};
