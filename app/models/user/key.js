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

  // Claimed when Blot emails a customer that a renewal invoice is waiting
  // for their bank's confirmation, so Stripe's retries send it once
  confirmPaymentEmail: function (uid, invoiceId) {
    return "user:" + uid + ":confirm_payment_email:" + invoiceId;
  },

  // Claimed when Blot reminds a customer that a renewal is still unpaid,
  // once per failed renewal invoice
  overdueReminderEmail: function (uid, invoiceId) {
    return "user:" + uid + ":overdue_reminder_email:" + invoiceId;
  },

  // When Blot warned a closed account that it will delete it, and the date
  // the warning gave (models/user/deletionWarning). Cleared when the
  // account reopens.
  deletionWarning: function (uid) {
    return "user:" + uid + ":deletion_warning";
  },

  // Held while the deletion warning is being sent
  deletionWarningClaim: function (uid) {
    return "user:" + uid + ":deletion_warning:sending";
  },

  // Claimed when Blot tells a PayPal customer a payment failed, once per
  // missed payment (keyed on when it was due); holds when it was sent
  paypalOverdueEmail: function (uid, subscriptionId, startedAt) {
    return (
      "user:" +
      uid +
      ":paypal_overdue_email:" +
      subscriptionId +
      ":" +
      startedAt
    );
  },

  paypalCancelEmail: function (uid, subscriptionId) {
    return "user:" + uid + ":paypal_cancel_email:" + subscriptionId;
  },
};
