const _ = require("lodash");

module.exports = function deserialize(sourceObj, model) {
  // We don't want to modify the
  // obj passed in case we use it
  // elsewhere in future
  const obj = _.cloneDeep(sourceObj);

  for (const i in obj) {
    if (model[i] === "object" || model[i] === "array")
      obj[i] = JSON.parse(obj[i]);

    if (model[i] === "boolean") obj[i] = obj[i] === "true";
  }

  // ensure(obj, model);

  return obj;
};
