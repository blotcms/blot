const getById = require("./getById");
const ensure = require("../../helper/ensure");
const client = require("../client");
const key = require("./key");

module.exports = async function remove(uid) {
  ensure(uid, "string");

  const user = await getById(uid);

  if (!user) throw new Error("No user");

  let keys = [
    key.user(uid),
    key.email(user.email),
    "sync:lease:" + uid,
    "sync:again:" + uid,
  ];

  if (user.subscription && user.subscription.customer) {
    keys.push(key.customer(user.subscription.customer));
  }

  if (user.paypal && user.paypal.id) {
    keys.push(key.paypal(user.paypal.id));
  }

  // Everything else under the user's prefix, such as the git client's token
  // and status
  for await (const found of client.scanIterator({
    MATCH: "user:" + uid + ":*",
    COUNT: 1000,
  })) {
    keys = keys.concat(found);
  }

  const multi = client.multi();

  multi.sRem(key.uids, uid);
  multi.del(keys);

  await multi.exec();
};
