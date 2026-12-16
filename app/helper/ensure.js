const type = require("./type");

function str(len) {
  let res = "";
  while (res.length < len) res += " ";
  return res;
}

function printarr(arr, indent) {
  for (let i = 0; i < arr.length; i++) {
    const comma = i === arr.length - 1 ? "" : ",";
    const variable = arr[i];

    console.log(
      "%s %s",
      str(indent) + variable + comma,
      "(" + type(variable) + ") "
    );
  }
}

function print(obj, indent) {
  indent = indent || 1;

  if (indent === 1) console.log("{");

  for (const i in obj) {
    const comma = i === Object.keys(obj).slice(-1)[0] ? "" : ",";
    let variable = obj[i];

    if (type(variable, "array")) {
      console.log("%s", str(indent) + '"' + i + '": [');
      printarr(variable, indent + 2);
      console.log("%s", str(indent) + "]" + comma);
      continue;
    }

    if (type(variable, "object")) {
      console.log("%s", str(indent) + '"' + i + '": {');
      print(variable, indent + 2);
      console.log("%s", str(indent) + "}" + comma);
      continue;
    }

    // Prepare variable for printing...
    if (type(variable, "string")) {
      if (variable.length > 100) {
        variable = variable.slice(0, 100) + "...";
      }

      variable = '"' + variable + '"';
    }

    console.log(
      "%s %s %s",
      str(indent) + '"' + i + '":',
      variable + comma,
      "(" + type(variable) + ") "
    );
  }

  if (indent === 1) console.log("}");
}

function debug(param, is) {
  console.log();
  console.log("------------------------------------------");

  console.log("Expected:");

  print(is);
  console.log();

  console.log("Actual:");

  print(param);
  console.log();

  console.log("In summary object is:");

  for (const i in is) {
    if (param[i] === undefined) {
      console.log(
        "%s",
        '- missing key "' +
          i +
          '" that is specified in the model with type "' +
          is[i] +
          '".'
      );

      continue;
    }

    if (!type(param[i], is[i])) {
      console.log(
        "%s",
        '- of wrong type for key "' +
          i +
          '" which should be type "' +
          is[i] +
          '".'
      );

      continue;
    }
  }

  for (const x in param) {
    if (!is[x]) {
      console.log(
        "%s",
        '- has key "' + x + '" that is not specified in the model.'
      );
      continue;
    }
  }

  console.log("------------------------------------------");
  console.log();
}

function ensure(param, is, strictly, recursive) {
  if (type(is) === "array") {
    for (const x in param) {
      ensure(param[x], is[0]);
    }

    return { and: ensure };
  }

  const deleted = [];

  if (type(is) === "object") {
    try {
      for (const i in param) {
        if (is[i]) {
          ensure(param[i], is[i], strictly, true);
        } else {
          delete param[i];
          deleted.push(i);
        }
      }

      if (strictly) for (const j in is) ensure(param[j], is[j], strictly, true);
    } catch (e) {
      if (!recursive) debug(param, is);
      throw e;
    }

    if (deleted.length) {
      console.log("%s", "Removed extraneous keys " + deleted.join(", "));
    }
  } else if (type(param) !== is)
    throw new TypeError(
      'Param "' + param + '" must be a ' + is + ". Its type is " + type(param)
    );

  return { and: ensure };
}

module.exports = ensure;
