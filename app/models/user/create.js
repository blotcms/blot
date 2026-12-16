const ensure = require("../../helper/ensure");
const key = require("./key");
const client = require("../client");
const validate = require("./validate");
const generateId = require("./generateId");

module.exports = async function create(
  email,
  passwordHash,
  subscription,
  paypal
) {
  ensure(email, "string")
    .and(passwordHash, "string")
    .and(subscription, "object")
    .and(paypal, "object");

  try {
    // Retry with a new ID if the generated one was in use
    while (true) {
      const uid = generateId();

      let user = {
        uid: uid,
        isDisabled: false,
        blogs: [],
        lastSession: "",
        created: Date.now(),
        welcomeEmailSent: false,
        email: email,
        subscription: subscription,
        paypal: paypal,
        paypalPrevious: [],
        paymentMethods: [],
        paymentMethodsSyncedAt: 0,
        passwordHash: passwordHash,
      };

      user = (await validate({ uid: uid }, user)).user;

      const userString = JSON.stringify(user);

      // Claim the ID before writing anything else: a transaction can't stop
      // part way, so a collision checked inside one still overwrote the
      // existing user and its email index
      const claimed = await client.setNX(key.user(uid), userString);
      if (!claimed) continue;

      // If I add or remove an index key here (email/customer/paypal),
      // also update the indexes() helper in set.js.
      const multi = client.multi();
      multi.sAdd(key.uids, uid);
      multi.set(key.email(user.email), uid);

      // some users might not have stripe subscriptions
      if (user.subscription && user.subscription.customer)
        multi.set(key.customer(user.subscription.customer), uid);

      // some users might not have paypal subscriptions
      if (user.paypal && user.paypal.id)
        multi.set(key.paypal(user.paypal.id), uid);

      await multi.exec();

      return user;
    }
  } catch (err) {
    console.log(err);
    throw err;
  }
};
