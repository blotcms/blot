var moment = require("moment");
var subscriptionLifecycle = require("./subscriptionLifecycle");
var overdueSince = require("./overdueSince");

// True when Stripe reports the subscription's collection is paused (e.g. an
// admin paused it by hand on Stripe to keep a site around without billing
// it). This is Stripe's own field on the cached subscription, refreshed by
// the subscription webhook - nothing we set ourselves. A paused account
// should never be treated as overdue or cancelled, whatever its stale status
// says from before the pause.
function isPaused(user) {
  return Boolean(
    user && user.subscription && user.subscription.pause_collection
  );
}

// Overdue details for a user, measured from when they actually went overdue.
// Only unpaid users cost a Stripe lookup (see overdueSince).
async function overdueFor(user) {
  if (isPaused(user)) {
    return { overdue: false, startedAt: null, phase: null };
  }

  var startedAt = await overdueSince(user);

  return subscriptionLifecycle.overdueDetails(user, Date.now(), startedAt);
}

// Decides whether a user has passed their grace period and is due for removal,
// given the result of overdueFor. Shared by the daily scheduler job and
// scripts/user/delete-users-to-remove.js so they can't disagree.
function removalCandidate(user, overdue) {
  if (isPaused(user)) return null;

  var details = subscriptionLifecycle.cancellationDetails(user);

  if (
    details.cancelled &&
    details.periodEnded &&
    subscriptionLifecycle.deletionDue(user)
  ) {
    return {
      user: user,
      reason: "cancelled",
      description:
        "cancelled, subscription period ended " +
        moment(details.periodEndedAt).fromNow() +
        " (" +
        new Date(details.periodEndedAt).toISOString() +
        "), provider=" +
        details.provider,
    };
  }

  if (overdue && overdue.overdue && overdue.phase === "deletion_flow") {
    return {
      user: user,
      reason: "overdue",
      description:
        "overdue since " +
        moment(overdue.startedAt).fromNow() +
        " (" +
        new Date(overdue.startedAt).toISOString() +
        ")",
    };
  }

  return null;
}

// Runs one of the dashboard's account deletion steps (Express middleware
// style); rejects with its error
function runStep(step, req, res) {
  return new Promise(function (resolve, reject) {
    step(req, res, function (err) {
      if (err) return reject(err);
      resolve();
    });
  });
}

// Deletes an account that removalCandidate picked: cancels what is left of
// the subscription (deleting the Stripe customer or cancelling the PayPal
// subscription), clears any pending site-removal billing, removes the blogs,
// then the user. Shared by the daily scheduler job and
// scripts/user/delete-users-to-remove.js.
//
// Unlike the dashboard's own deletion route this never issues the
// first-period refund (the account stopped paying or ran out its paid
// period) and does not email the customer, who was already told when the
// account was closed.
async function deleteAccount(user) {
  // Required here rather than at the top: the dashboard module loads
  // models/user, which this file must not depend on at load time.
  var Delete = require("dashboard/account/delete");

  // deleteSubscription calls ensureIssueDeletionRefund, which returns at
  // once when this flag is set
  var req = { user: user, issueDeletionRefundHandled: true };
  var res = {};

  for (const step of [
    Delete.exports.subscription,
    Delete.exports.clearRemovalBilling,
    Delete.exports.blogs,
    Delete.exports.user,
  ]) {
    await runStep(step, req, res);
  }
}

module.exports = {
  deleteAccount: deleteAccount,
  isPaused: isPaused,
  overdueFor: overdueFor,
  removalCandidate: removalCandidate,
};
