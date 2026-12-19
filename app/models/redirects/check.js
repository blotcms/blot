const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const get = require("./get");
const util = require("./util");
const is = util.is;
const isRegex = util.isRegex;

async function lookup(blogID, input) {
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

// A rule for /old applies to /old?utm_source=x too. Rules that name the query
// keep priority (they are tried on the full URL first). The visitor's query
// goes on to the target unless the target has a query of its own, so tracking
// parameters survive the redirect.
function carryQuery(to, query) {
  if (to.indexOf("?") !== -1) return to;

  const hash = to.indexOf("#");

  if (hash === -1) return to + query;

  return to.slice(0, hash) + query + to.slice(hash);
}

async function check(blogID, input) {
  ensure(blogID, "string").and(input, "string");

  const redirect = await lookup(blogID, input);

  if (redirect) return redirect;

  const queryStart = input.indexOf("?");

  if (queryStart === -1) return;

  const withoutQuery = await lookup(blogID, input.slice(0, queryStart));

  if (!withoutQuery) return;

  const to = carryQuery(withoutQuery, input.slice(queryStart));

  // A rule such as /page to /page?lang=en would send /page?lang=en to itself
  if (to === input) return;

  return to;
}

module.exports = check;
