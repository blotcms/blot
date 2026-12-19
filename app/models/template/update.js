const ensure = require("../../helper/ensure");
const resolveID = require("./util/resolveID");
const setMetadata = require("./setMetadata");

module.exports = async function update(owner, name, metadata) {
  ensure(owner, "string").and(name, "string").and(metadata, "object");

  const id = await resolveID(owner, name);

  return setMetadata(id, metadata);
};
