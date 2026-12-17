const client = require("../../models/client");

// Counts an action that emails an address someone typed, per account per
// day, in Redis so every container agrees. Resolves to true once the count
// passes the limit.
module.exports = async function overDailyLimit(counter, limit) {
  // The day starts with the first one (Redis 6.2 has no EXPIRE NX)
  const [, count] = await client
    .multi()
    .set(counter, "0", { NX: true, EX: 24 * 60 * 60 })
    .incr(counter)
    .exec();
  return Number(count) > limit;
};
