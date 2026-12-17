module.exports = {
  uids: "uids",

  // uids whose removal has started (models/user/removal deleteAccount)
  removing: "users:removing",

  user: function (uid) {
    return "user:" + uid + ":info";
  },

  // When the account last ended its dashboard sessions, in ms: a session
  // which signed in before then is signed out (models/user/sessions). Kept
  // out of the user record, whose validation would drop it in an older
  // release after a rollback.
  sessionsAfter: function (uid) {
    return "user:" + uid + ":sessions_after";
  },

  // A change of email waiting for the new address to confirm it, under the
  // SHA-256 of the link's token (models/user/emailChange)
  emailChange: function (tokenHash) {
    return "email_change:" + tokenHash;
  },

  accessToken: function (token) {
    return "token:" + token;
  },

  email: function (email) {
    return "email:" + email;
  },

  // The encrypted authenticator secret, set while two-factor
  // authentication is on (models/user/totp). Kept out of the user record,
  // whose validation would drop it in an older release after a rollback.
  totpSecret: function (uid) {
    return "user:" + uid + ":totp_secret";
  },

  // Hashes of the unused two-factor backup codes (models/user/totp)
  totpBackupCodes: function (uid) {
    return "user:" + uid + ":totp_backup_codes";
  },

  // Claimed when a code from the authenticator app is used, so it can't be
  // used again while it is still valid
  totpUsedCode: function (uid, code) {
    return "user:" + uid + ":totp_used:" + code;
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

  // When the PayPal missed payment Blot last emailed a customer about
  // started, so PayPal's retries, which move the failure date, are one
  // episode (models/user/paypalOverdue)
  paypalOverdueEpisode: function (uid, subscriptionId) {
    return "user:" + uid + ":paypal_overdue_episode:" + subscriptionId;
  },

  // Held while the overdue payment page suspends, captures and reactivates
  // a PayPal subscription (models/user/paypalCapture)
  paypalPaymentLock: function (uid) {
    return "user:" + uid + ":paypal_payment:lock";
  },

  // Counts the overdue payment page's captures PayPal turned down for one
  // missed payment, so each new attempt gets its own PayPal-Request-Id
  paypalCaptureAttempt: function (uid, subscriptionId, startedAt) {
    return (
      "user:" +
      uid +
      ":paypal_capture_attempt:" +
      subscriptionId +
      ":" +
      startedAt
    );
  },

  // Set when Blot captured a PayPal outstanding balance but PayPal would
  // not reactivate the subscription, so it isn't taken as suspended by hand
  paypalCapturedAwaitingActivation: function (uid, subscriptionId) {
    return "user:" + uid + ":paypal_captured:" + subscriptionId;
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
