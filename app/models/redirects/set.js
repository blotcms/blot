const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const util = require("./util");
const matches = util.matches;

// var drop = require('./drop');

async function set(blogID, mappings) {
  ensure(blogID, "string").and(mappings, "array");

  const redirects = key.redirects(blogID);

  let allKeys = await client.zRange(redirects, 0, -1);
  const multi = client.multi();

  allKeys = allKeys || [];
  allKeys = allKeys.map(function (from) {
    return key.redirect(blogID, from);
  });
  allKeys.push(redirects);

  multi.del(allKeys);

  mappings.forEach(function (redirect, index) {
    const from = redirect.from;
    const to = redirect.to;
    const fromKey = key.redirect(blogID, from);

    index = parseInt(index);

    if (isNaN(index)) throw new Error("forEach returned a NaN index");

    const candidates = mappings.slice(0, index);

    if (!from || !to || matches(to, candidates)) return;

    ensure(from, "string")
      .and(to, "string")
      .and(index, "number")
      .and(fromKey, "string")
      .and(redirects, "string");

    multi.zAdd(redirects, {
      score: index,
      value: from,
    });
    multi.set(fromKey, to);
  });

  await multi.exec();
}

module.exports = set;
