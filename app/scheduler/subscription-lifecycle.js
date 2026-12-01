var clfdate = require("helper/clfdate");
var User = require("models/user");
var eachUser = require("../../scripts/each/user");
var email = require("helper/email");
var subscriptionLifecycle = require("models/user/subscriptionLifecycle");
var removal = require("models/user/removal");

// A run that finds more accounts than this to remove deletes none of them and
// emails the list instead, in case a bug (or a Stripe outage that makes
// everyone look overdue) has picked accounts that should stay. Removals then
// need scripts/user/delete-users-to-remove.js.
var MAX_REMOVALS_PER_RUN = 25;

// Re-reads the account and checks it again just before deleting it: the scan
// over every user takes a while, and the customer may have paid, resubscribed
// or been re-enabled since it was looked at. Resolves to the fresh removal
// candidate, or null to leave the account alone.
async function recheck(uid) {
  var user = await User.getById(uid);

  if (!user) return null;

  // Only an account that is already closed is ever removed
  if (!user.isDisabled) return null;

  var overdue = await removal.overdueFor(user);

  return removal.removalCandidate(user, overdue);
}

module.exports = async function processSubscriptionLifecycle() {
  var disabled = 0;
  var candidates = [];

  // Records the user as due for removal if they've passed their grace period.
  // The decision lives in models/user/removal so it matches
  // scripts/user/delete-users-to-remove.js. wasDisabled says whether the
  // account was closed before this run: one this run has only just closed is
  // left until the next run, so the customer has at least a day between the
  // closure email and the removal.
  function queueRemoval(user, overdue, wasDisabled) {
    var candidate = removal.removalCandidate(user, overdue);

    if (!candidate || !wasDisabled) return;

    candidates.push({
      uid: user.uid,
      email: user.email,
      reason: candidate.description,
    });
  }

  async function processUser(user, overdue) {
    if (overdue.overdue) {
      var overdueStartedAtISO = overdue.startedAt
        ? new Date(overdue.startedAt).toISOString()
        : "unknown";

      if (overdue.phase === "grace_active") {
        console.log(
          clfdate(),
          "Subscription lifecycle overdue phase=grace_active",
          user.email,
          "startedAt=" + overdueStartedAtISO
        );

        // Nothing to do. This job never re-enables accounts: it can't tell
        // an account disabled for being overdue from one disabled by hand.
        return;
      }

      if (overdue.phase === "disabled_grace") {
        console.log(
          clfdate(),
          "Subscription lifecycle overdue phase=disabled_grace",
          user.email,
          "startedAt=" + overdueStartedAtISO
        );

        if (user.isDisabled) return;

        await User.disable(user);

        disabled += 1;

        // OVERDUE_CLOSURE tells both the user and the admin, so no
        // separate admin-only email is sent for the same event.
        email.OVERDUE_CLOSURE(user.uid);

        return;
      }

      console.log(
        clfdate(),
        "Subscription lifecycle overdue phase=deletion_flow",
        user.email,
        "startedAt=" + overdueStartedAtISO
      );

      var wasDisabled = Boolean(user.isDisabled);

      if (!wasDisabled) {
        await User.disable(user);
        disabled += 1;
        // This user skipped disabled_grace (e.g. the job failed to reach
        // them during that window), so this is the first time they're
        // actually disabled - tell them here instead.
        email.OVERDUE_CLOSURE(user.uid);
      }

      return queueRemoval(user, overdue, wasDisabled);
    }

    var details = subscriptionLifecycle.cancellationDetails(user);

    if (!details.cancelled || !details.periodEnded) return;

    var closedBefore = Boolean(user.isDisabled);

    if (!closedBefore) {
      await User.disable(user);
      disabled += 1;
      // PayPal stays CANCELLED through the end of the paid period, so the
      // cancellation webhook does not close the account. Email when this
      // job is what disables it. Stripe already emails from its webhook.
      if (
        details.provider === "paypal" &&
        user.paypal &&
        String(user.paypal.status).toUpperCase() === "CANCELLED"
      )
        email.CLOSED(user.uid);
    }

    queueRemoval(user, overdue, closedBefore);
  }

  // Never rejects, so the iteration over users carries on whatever happens
  // to one of them
  async function handleUser(user) {
    var overdue;

    try {
      overdue = await removal.overdueFor(user);
    } catch (err) {
      // A Stripe hiccup for one unpaid user shouldn't stop the whole job
      // (or the removal email); they'll be picked up on the next run.
      console.log(
        clfdate(),
        "Subscription lifecycle could not check overdue status",
        user.email,
        err
      );
      return;
    }

    // Likewise for a failed disable or removal: log it and move on so
    // the rest of the users (and the removal email) still get processed.
    try {
      await processUser(user, overdue);
    } catch (processErr) {
      console.log(
        clfdate(),
        "Subscription lifecycle could not process user",
        user.email,
        user.uid,
        processErr
      );
    }
  }

  try {
    await eachUser(handleUser);
  } catch (err) {
    console.log(clfdate(), "Subscription lifecycle job failed", err);
    throw err;
  }

  var removed = [];
  var failed = [];

  if (candidates.length > MAX_REMOVALS_PER_RUN) {
    console.log(
      clfdate(),
      "Subscription lifecycle found",
      candidates.length,
      "accounts to remove, over the limit of",
      MAX_REMOVALS_PER_RUN,
      "- removing none"
    );
  } else {
    // One at a time, after the scan, so deleting users doesn't change the
    // list eachUser is walking
    for (const candidate of candidates) {
      try {
        var fresh = await recheck(candidate.uid);

        if (!fresh) {
          console.log(
            clfdate(),
            "Subscription lifecycle no longer removing",
            candidate.email,
            candidate.uid
          );
          continue;
        }

        await removal.deleteAccount(fresh.user);

        console.log(
          clfdate(),
          "Subscription lifecycle removed",
          candidate.email,
          candidate.uid,
          fresh.description
        );

        removed.push({ email: candidate.email, reason: fresh.description });
      } catch (err) {
        console.log(
          clfdate(),
          "Subscription lifecycle could not remove",
          candidate.email,
          candidate.uid,
          err
        );

        failed.push({
          email: candidate.email,
          reason: candidate.reason,
          error: (err && err.message) || String(err),
        });
      }
    }
  }

  console.log(
    clfdate(),
    "Subscription lifecycle job complete",
    "disabled=" + disabled,
    "removed=" + removed.length,
    "failed=" + failed.length
  );

  try {
    if (candidates.length > MAX_REMOVALS_PER_RUN) {
      await email.USERS_DUE_FOR_REMOVAL("", {
        users: candidates,
        count: candidates.length,
        singular: candidates.length === 1,
        limit: MAX_REMOVALS_PER_RUN,
      });
    } else if (removed.length || failed.length) {
      await email.USERS_REMOVED("", {
        removed: removed,
        failed: failed,
        count: removed.length,
        singular: removed.length === 1,
      });
    }
  } catch (emailErr) {
    // Log and swallow: the lifecycle work already succeeded by this
    // point, so a transient email failure shouldn't fail the job.
    console.log(
      clfdate(),
      "Subscription lifecycle job failed to send removal summary",
      emailErr
    );
  }
};
