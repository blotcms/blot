const _ = require("lodash");
const MODEL = require("../scheme").TYPE;
const type = require("../../../helper/type");
const ensure = require("../../../helper/ensure");
const validator = {
  client: require("./client"),
  domain: require("./domain"),
  handle: require("./handle"),
  plugins: require("./plugins"),
  timeZone: require("./timeZone"),
  title: require("./title"),
};

// validator models should not modifiy the state of
// the database. they recieve a piece of information
// and return an error with explanation OR the piece
// of valid data.

// Export a function which provides async access
// to all the async modules. this requires user
// each time and is bad in that respect
// Resolves to the valid updates. Rejects with an object of errors keyed by
// field, or with the error that stopped validation.
module.exports = async function validate(blogID, updates) {
  ensure(blogID, "string").and(updates, MODEL);

  const validUpdates = {},
    errors = {},
    pending = [];

  for (const i in updates)
    if (type(validator[i]) === "function") {
      pending.push(i);
    } else {
      validUpdates[i] = updates[i];
    }

  // The validators all start together and finish in any order
  const results = await Promise.all(
    pending.map(function (key) {
      return validator[key](blogID, updates[key]).then(
        function (validUpdate) {
          return { key: key, validUpdate: validUpdate };
        },
        function (error) {
          return { key: key, error: error };
        }
      );
    })
  );

  results.forEach(function (result) {
    if (result.error) errors[result.key] = result.error;
    // validUpdate might be falsy (empty string, FALSE)
    if (result.validUpdate !== undefined)
      validUpdates[result.key] = result.validUpdate;
  });

  if (!_.isEmpty(errors)) throw errors;

  return validUpdates;
};
