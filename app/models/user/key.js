module.exports = {
  uids: "uids",

  // uids whose removal has started (models/user/removal deleteAccount)
  removing: "users:removing",

  user: function (uid) {
    return "user:" + uid + ":info";
  },

  accessToken: function (token) {
    return "token:" + token;
  },

  email: function (email) {
    return "email:" + email;
  },

  customer: function (customer) {
    return "customer:" + customer;
  },

  paypal: function (subscriptionId) {
    return "paypal:" + subscriptionId;
  },

  // Claimed by the first of the dashboard and the Stripe webhook to see a
  // subscription recover, so the recovery email goes out once
  recoveredEmail: function (uid, subscriptionId) {
    return "user:" + uid + ":recovered_email:" + subscriptionId;
  },

  paypalCancelEmail: function (uid, subscriptionId) {
    return "user:" + uid + ":paypal_cancel_email:" + subscriptionId;
  },
};
