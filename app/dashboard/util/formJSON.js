const ensure = require("../../helper/ensure");
const type = require("../../helper/type");
const arrayify = require("../../helper/arrayify");

// how to implement some rudimentary type coercion?
// would be nice to coerce strings -> numbs
// and strings -> bools

function formJSON(fields, model) {
  // console.log(fields);
  // console.log(model);

  if (model === undefined) model = {};

  ensure(fields, "object").and(model, "object");

  const obj = Object.create(null);

  for (const i in fields) {
    // Sometimes there are multiple values
    // for one field. Collapse them to one.
    if (type(fields[i]) === "array") {
      fields[i] = fields[i].pop();
      console.log("FormJSON: Multiple inputs with same name", i, fields[i]);
    }

    const terms = i.split(".");
    const totalTerms = terms.length;
    let val = fields[i];

    // Reject the entire field before traversing or creating any of its path.
    // These names can otherwise reach or modify JavaScript object prototypes.
    if (terms.some(isDangerousPathSegment)) continue;

    let parent = obj,
      modelDef = model;

    for (let j = 0; j < terms.length; j++) {
      const key = terms[j];

      // Recurse down the model tree too
      // until we reach a definition
      if (modelDef && modelDef[key]) {
        modelDef = modelDef[key];
      } else {
        modelDef = false;
      }

      parent[key] = parent[key] || Object.create(null);

      // At the leaf node
      // final term in list of terms
      if (j + 1 === totalTerms) {
        // At lowest level of type definition
        // and the types do not match
        if (type(modelDef) === "string" && type(val) !== modelDef) {
          try {
            if (modelDef === "string") val += "";

            if (modelDef === "number") val = parseFloat(val);

            if (modelDef === "boolean") {
              if (val === "off") {
                val = false;
              } else if (val === "on") {
                val = true;
              } else {
                val = parseBool(val);
              }
            }

            if (modelDef === "object" || modelDef === "array")
              val = JSON.parse(val);
          } catch (e) {
            console.log(
              "Could not coerce val to desired " +
                modelDef +
                " it is currently: "
            );
            console.log(val);
            console.log();
            console.log(e);
          }
        }

        parent[key] = val;
      }

      parent = parent[key];
    }
  }

  function catchArrays(obj, model) {
    for (const i in obj) {
      // console.log(i);

      if (type(model[i]) === "array") {
        obj[i] = arrayify(obj[i], function (item) {
          // arrayidy adds cruft like the name property
          // make sure we remove anything thats not in the
          // model definition for this item
          for (const x in item)
            if (model[i][0][x] === undefined) {
              delete item[x];
            }

          // this fixes a bug with nested objects in arrays
          // and is neccessary for blog.menu
          if (!Object.keys(item).length) return false;

          return item;
        });
      }

      if (type(model[i]) === "object") {
        // console.log(obj[i]);
        // console.log(model[i]);

        catchArrays(obj[i], model[i]);
      }
    }
  }

  catchArrays(obj, model);

  ensure(obj, model);

  return obj;
}

function isDangerousPathSegment(segment) {
  return (
    segment === "__proto__" ||
    segment === "constructor" ||
    segment === "prototype"
  );
}

function parseBool(string) {
  switch (string.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "1":
      return true;
    case "false":
    case "no":
    case "0":
    case null:
      return false;
    default:
      return Boolean(string);
  }
}

module.exports = formJSON;
