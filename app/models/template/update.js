const ensure = require("../../helper/ensure");
const makeID = require("./util/makeID");
const setMetadata = require("./setMetadata");

module.exports = async function update(owner, name, metadata) {
  ensure(owner, "string").and(name, "string").and(metadata, "object");

  const id = makeID(owner, name);

  return setMetadata(id, metadata);
};
