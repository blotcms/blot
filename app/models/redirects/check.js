const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const get = require("./get");
const util = require("./util");
const is = util.is;
const isRegex = util.isRegex;

async function check(blogID, input) {
  ensure(blogID, "string").and(input, "string");

  const redirects = key.redirects(blogID);

  const redirect = await get(blogID, input);

  if (redirect) return redirect;

  let cursor = "0";

  while (true) {
    // SORTED SET, precedence is important
    const response = await client.zScan(redirects, cursor);

    if (!response) return;

    cursor = response.cursor;
    const matches = response.members || [];

    if (!matches.length && cursor === "0") {
      return;
    }

    for (let i = 0; i < matches.length; i++) {
      const from = matches[i].value;

      if (isRegex(from) && is(input, from)) {
        return await get(blogID, from, input);
      }
    }

    if (cursor === "0") {
      return;
    }
  }
}

module.exports = check;
