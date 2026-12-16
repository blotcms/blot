const moment = require("moment");
const subscriptionLifecycle = require("./subscriptionLifecycle");
const overdueSince = require("./overdueSince");
const providerCheck = require("./providerCheck");
const getById = require("./getById");
const key = require("./key");
const client = require("models/client");
const deletionWarning = require("./deletionWarning");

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

// Overdue details for a user, measured from when they actually went overdue:
// their oldest open invoice (see overdueSince), whose id comes back as
// invoiceId. Only past_due and unpaid users cost a Stripe lookup.
async function overdueFor(user) {
  if (isPaused(user)) {
    return { overdue: false, startedAt: null, phase: null };
  }

  const invoice = await overdueSince.openInvoice(user);

  // The first missed PayPal payment of this episode, as Blot stored it.
  // Required here: paypalOverdue loads the email module.
  const paypalOverdue = require("./paypalOverdue");
  const missed = paypalOverdue.episode(user);
  const paypalStartedAt = missed
    ? await paypalOverdue.episodeStart(user.uid, missed, false)
    : null;

  const details = subscriptionLifecycle.overdueDetails(
    user,
    Date.now(),
    invoice && invoice.overdueAt * 1000,
    paypalStartedAt
  );

  if (details.overdue && invoice) details.invoiceId = invoice.id;

  return details;
}

// Decides whether a user has passed their grace period and is due for removal,
// given the result of overdueFor. Shared by the daily scheduler job and
// scripts/user/delete-users-to-remove.js so they can't disagree.
function removalCandidate(user, overdue) {
  if (isPaused(user)) return null;

  const details = subscriptionLifecycle.cancellationDetails(user);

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
      provider: overdue.provider || null,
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

// When a closed account becomes due for removal, as ms, by the same rules as
// removalCandidate: a cancelled one a month after its paid period ended, an
// overdue one two months after its renewal failed. Null for an account
// that isn't heading for removal. The deletion warning goes out a week
// before this.
function deletionDueAt(user, overdue) {
  if (isPaused(user)) return null;

  if (overdue && overdue.overdue)
    return subscriptionLifecycle.overdueSchedule(overdue.startedAt).deletesAt;

  const details = subscriptionLifecycle.cancellationDetails(user);

  if (details.cancelled && details.periodEnded && details.periodEndedAt)
    return details.periodEndedAt + subscriptionLifecycle.ONE_MONTH_MS;

  return null;
}

// Warns a closed account a week before Blot deletes it
// (models/user/deletionWarning). Asks Stripe and PayPal first, as
// confirmRemoval does, whether they would keep the account on its due date,
// so a customer the providers show still paying isn't told their account
// is going. Resolves to { sent: true }, { skipped: reason } when the
// providers would keep it, or null when no warning is due. Rejects when a
// provider can't be reached or the email isn't sent, so the next run tries
// again.
async function warnOfDeletion(user, overdue, now) {
  now = now || Date.now();

  if (!user || !user.isDisabled) return null;

  const dueAt = deletionDueAt(user, overdue);

  if (!dueAt || !(await deletionWarning.due(user.uid, dueAt, now))) return null;

  const reason = await module.exports.providerCheck(
    user,
    overdue && overdue.overdue
      ? { reason: "overdue", provider: overdue.provider || null }
      : { reason: "cancelled" },
    Math.max(dueAt, now)
  );

  if (reason) return { skipped: reason };

  if (await deletionWarning.send(user, dueAt, now)) return { sent: true };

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

// Accounts whose removal started but didn't finish: deleteAccount adds the
// uid before its first step and takes it out after its last. The Stripe or
// PayPal step may already have run for these, so they no longer look
// cancelled or overdue and are finished without the usual checks.
async function unfinished() {
  return await client.sMembers(key.removing);
}

// Re-reads the account and checks it again just before it is removed, this
// time asking Stripe and PayPal too. Resolves to { user, description } to go
// ahead, or { keep: reason } to leave the account alone. Rejects when a
// provider can't be reached.
async function confirmRemoval(uid) {
  const user = await getById(uid);
  const resuming = await client.sIsMember(key.removing, uid);

  if (!user) {
    if (resuming) await client.sRem(key.removing, uid);
    return { keep: "the account no longer exists" };
  }

  // Only an account that is already closed is ever removed
  if (!user.isDisabled) return { keep: "the account is open" };

  // A removal cut short is finished whatever its subscription now looks
  // like, since the Stripe or PayPal step may already have run. It is still
  // kept if the account was paused since, or the providers show a live
  // subscription: the attempt may have failed before anything was deleted.
  if (resuming) {
    if (isPaused(user)) return { keep: "the subscription is paused" };

    const resumeReason = await module.exports.providerCheck(user, {
      reason: "resuming",
    });

    if (resumeReason) return { keep: resumeReason };

    return { user: user, description: "finishing a removal cut short" };
  }

  const overdue = await module.exports.overdueFor(user);
  const candidate = removalCandidate(user, overdue);

  if (!candidate) return { keep: "no longer due for removal" };

  // Never without the warning, and never before the date it gave
  const held = await deletionWarning.holdReason(
    uid,
    deletionDueAt(user, overdue)
  );

  if (held) return { keep: held };

  const reason = await module.exports.providerCheck(user, candidate);

  if (reason) return { keep: reason };

  return { user: user, description: candidate.description };
}

// Deletes an account that confirmRemoval cleared: cancels what is left of
// the subscription (deleting the Stripe customer and cancelling the PayPal
// subscription), clears any pending site-removal billing, removes the blogs,
// then the user. Shared by the daily scheduler job and
// scripts/user/delete-users-to-remove.js.
//
// Unlike the dashboard's own deletion route this never issues the
// first-period refund (the account stopped paying or ran out its paid
// period), and it sends its own email, ACCOUNT_REMOVED, which says Blot
// removed the account rather than DELETED's "You deleted your Blot account".
async function deleteAccount(user) {
  // Required here rather than at the top: the dashboard module loads
  // models/user, which this file must not depend on at load time.
  const Delete = require("dashboard/account/delete");

  // deleteSubscription calls ensureIssueDeletionRefund, which returns at
  // once when this flag is set
  const req = { user: user, issueDeletionRefundHandled: true };
  const res = {};

  await client.sAdd(key.removing, user.uid);

  for (const step of [
    Delete.exports.subscription,
    Delete.exports.clearRemovalBilling,
    Delete.exports.blogs,
    Delete.exports.user,
  ]) {
    await runStep(step, req, res);
  }

  await client.sRem(key.removing, user.uid);

  // The account is gone, so the email takes the address from the user object
  // rather than a uid. A failed send is logged and doesn't undo the removal.
  try {
    await require("helper/email").ACCOUNT_REMOVED("", user);
  } catch (err) {
    console.log(
      "Could not email",
      user.email,
      "that their account was removed",
      err
    );
  }
}

module.exports = {
  confirmRemoval: confirmRemoval,
  deleteAccount: deleteAccount,
  deletionDueAt: deletionDueAt,
  isPaused: isPaused,
  overdueFor: overdueFor,
  providerCheck: providerCheck,
  removalCandidate: removalCandidate,
  unfinished: unfinished,
  warnOfDeletion: warnOfDeletion,
};
