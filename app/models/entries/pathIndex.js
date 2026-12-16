const ensure = require("../../helper/ensure");
const redis = require("../client");

function entriesKey(blogID) {
  return "blog:" + blogID + ":entries";
}

function lexKey(blogID) {
  return "blog:" + blogID + ":entries:lex";
}

// async backfillIndex(blogID) rebuilds the lex index from the entries list and
// resolves how many ids it holds.
const backfillIndex = async function backfillIndex(blogID) {
  ensure(blogID, "string");

  const ids = await redis.zRange(entriesKey(blogID), 0, -1);
  const multi = redis.multi();

  multi.del(lexKey(blogID));

  if (ids && ids.length) {
    for (let i = 0; i < ids.length; i++) {
      multi.zAdd(lexKey(blogID), { score: 0, value: ids[i] });
    }
  }

  await multi.exec();

  return ids ? ids.length : 0;
};

module.exports = {
  lexKey: lexKey,
  backfillIndex: backfillIndex,
};
