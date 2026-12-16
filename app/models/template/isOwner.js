const key = require("./key");
const client = require("../client");

module.exports = async function isOwner(owner, id) {
  const isMember = await client.sIsMember(key.blogTemplates(owner), id);

  return !!isMember;
};
