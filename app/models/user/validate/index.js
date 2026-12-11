var ensure = require("helper/ensure");

var MODEL = require("../model");
var toStored = require("helper/stripe").toStored;

var validators = {
  email: require("./email"),
};

// async validate(user, updates) merges the updates into user and resolves
// { user, changes }. It rejects with the first validation error.
module.exports = async function validate(user, updates) {
  ensure(user, MODEL).and(updates, "object");

  var changes = [];

  // Every write of a Stripe subscription, whichever API version it was read
  // in, stores the fields its readers expect (see helper/stripe)
  if (updates.subscription)
    updates = Object.assign({}, updates, {
      subscription: toStored(updates.subscription),
    });

  ensure(updates, MODEL);

  // All the updates are validated at once, and the first error wins
  await Promise.all(
    Object.keys(updates).map(async function (name) {
      var value = updates[name];

      ensure(value, MODEL[name]);

      if (!validators[name]) {
        user[name] = value;
        changes.push(name);
        return;
      }

      value = await validators[name](user, value);

      if (value && user[name] !== value) {
        user[name] = value;
        changes.push(name);
      }
    })
  );

  // Added after users existed: records written before it get it here, on
  // their next save, rather than through a backfill
  if (user.paymentMethodsSyncedAt === undefined)
    user.paymentMethodsSyncedAt = 0;
  if (user.totpEnabled === undefined) user.totpEnabled = false;
  if (user.totpSecret === undefined) user.totpSecret = "";

  // Check user properties are correct type
  ensure(user, MODEL, true);

  return { user: user, changes: changes };
};
