const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const _ = require("lodash");

async function list(blogID) {
  ensure(blogID, "string");

  const redirects = key.redirects(blogID);

  const froms = await client.zRange(redirects, 0, -1);

  if (!froms.length) return [];

  const fromKeys = _.map(froms, function (from) {
    return key.redirect(blogID, from);
  });

  const tos = await client.mGet(fromKeys);

  if (tos.length !== froms.length) {
    throw new Error("Length mismatch");
  }

  const allRedirects = _.zip(froms, tos);

  let i = 0;

  return _.map(allRedirects, function (redir) {
    return {
      from: redir[0],
      to: redir[1],
      index: i++,
    };
  });
}

module.exports = list;
