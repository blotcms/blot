const client = require("../client");
const ensure = require("../../helper/ensure");
const Key = require("./key");

const MAX_404s = 500;

module.exports = async function (blogID, url) {
  ensure(blogID, "string").and(url, "string");

  const key = Key.everything(blogID);
  const now = Date.now();
  const thirtyDaysAgo = now - 1000 * 60 * 60 * 24 * 30;

  const multi = client.multi();

  // Add the new 404
  multi.zAdd(key, {
    score: now,
    value: url,
  });

  // Remove any entries which are older than 30 days
  // -inf is to avoid looking up the lowest score in the sorted set.
  multi.zRemRangeByScore(key, "-inf", thirtyDaysAgo);

  // Trim the list of 404s
  multi.zRemRangeByRank(key, 0, -MAX_404s);

  await multi.exec();
};
