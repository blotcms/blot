const _ = require("lodash");
const TYPE = require("./scheme").TYPE;
const type = require("../../helper/type");

function serialize(sourceObj) {
  // We don't want to modify the
  // obj passed in case we use it
  // elsewhere in future
  const obj = _.cloneDeep(sourceObj);

  for (const i in obj) {
    if (
      type(TYPE[i]) === "object" ||
      type(TYPE[i]) === "array" ||
      TYPE[i] === "object" ||
      TYPE[i] === "array"
    ) {
      obj[i] = JSON.stringify(obj[i]);
    }

    if (TYPE[i] === "boolean") {
      obj[i] = obj[i] ? "true" : "false";
    }
  }

  return obj;
}

function deserialize(sourceObj) {
  // A Redis hash reply is a flat object of strings, so a shallow copy keeps
  // the source (perhaps a cached reply) untouched as well as a deep one does
  const obj = { ...sourceObj };

  for (const i in obj) {
    if (
      type(TYPE[i]) === "object" ||
      type(TYPE[i]) === "array" ||
      TYPE[i] === "object" ||
      TYPE[i] === "array"
    )
      obj[i] = JSON.parse(obj[i]);

    if (TYPE[i] === "boolean") obj[i] = obj[i] === "true";

    if (TYPE[i] === "number") obj[i] = parseInt(obj[i]);
  }

  return obj;
}

serialize.de = deserialize;

module.exports = serialize;
