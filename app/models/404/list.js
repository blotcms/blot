const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const moment = require("moment");

// list(blogID, [options]) resolves to { list, ignored, totals }: the active
// and the ignored 404s, newest first, each { url, time }. With
// options.limit, list and ignored each hold at most that many, and only
// those are formatted (a relative time per row is the costly part); totals
// still counts every row, as { list, ignored }.
module.exports = async function (blogID, options) {
  ensure(blogID, "string");

  const limit = options && options.limit > 0 ? options.limit : Infinity;
  const everythingKey = key.everything(blogID);
  const ignoreKey = key.ignore(blogID);

  ensure(everythingKey, "string").and(ignoreKey, "string");

  const data = await Promise.all([
    client.sMembers(ignoreKey),
    client.zRangeWithScores(everythingKey, 0, -1, { REV: true }),
  ]);

  const ignoreThese = new Set(data[0]);
  const response = data[1];

  ensure(response, "array");

  const list = [];
  const ignored = [];
  const totals = { list: 0, ignored: 0 };

  response.forEach(function (entry) {
    const isIgnored = ignoreThese.has(entry.value);
    const bucket = isIgnored ? ignored : list;

    if (isIgnored) totals.ignored++;
    else totals.list++;

    if (bucket.length >= limit) return;

    bucket.push({
      url: entry.value,
      time: moment.utc(entry.score).fromNow(),
    });
  });

  return { list, ignored, totals };
};
