const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const util = require("./util");
const map = util.map;
const notRegex = util.notRegex;

module.exports = async function get(blogID, from, input) {
  ensure(blogID, "string").and(from, "string");

  const fromKey = key.redirect(blogID, from);
  const to = await client.get(fromKey);

  if (notRegex(to) || !input) {
    return to;
  }

  // this is only neccessary for from, if from is a regex
  let redirect;

  try {
    redirect = map(input, from, to);
  } catch (e) {}

  // WE SHOULD CACHE THIS RESPONSE HERE.... ?
  // HOW TO BIND IT to the core FROM PATTERN ?
  redirect = redirect !== from ? redirect : null;

  return redirect;
};
