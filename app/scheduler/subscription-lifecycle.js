const clfdate = require("../helper/clfdate");
const config = require("../config");
const User = require("../models/user");
const eachUser = require("../../scripts/each/user");
const email = require("../helper/email");
const subscriptionLifecycle = require("../models/user/subscriptionLifecycle");
const removal = require("../models/user/removal");
const deletionDates = require("../models/user/deletionDates");
const deletionWarning = require("../models/user/deletionWarning");
const overdueReminder = require("../models/user/overdueReminder");
const paypalCapture = require("../models/user/paypalCapture");

// A run that finds more accounts than this to remove deletes none of them and
// emails the list instead, in case a bug (or a Stripe outage that makes
// everyone look overdue) has picked accounts that should stay. Removals then
// need scripts/user/delete-users-to-remove.js.
const MAX_REMOVALS_PER_RUN = 25;

// Required when used: the webhook module loads the dashboard's helpers
function paypalWebhook() {
  return require("../dashboard/webhooks/paypal_webhook");
}

// How long after a renewal was due PayPal has had to take it or report it
const RENEWAL_SETTLED_MS = 24 * 60 * 60 * 1000;

// Whether this run is about to act on a PayPal account from its stored
// record: one overdue on PayPal (to close it, email it or queue its
// removal), or one whose PayPal subscription has ended and isn't closed yet.
// Also one that looks paid up but whose stored renewal date has passed: the
// webhook for that renewal, paid or failed, was missed, and only PayPal can
// say which.
function paypalNeedsRefresh(user, overdue) {
  if (!user.paypal || !user.paypal.id) return false;
  if (!subscriptionLifecycle.paypalIsCurrent(user)) return false;

  if (overdue.overdue) return overdue.provider === "paypal";

  const billing = user.paypal.billing_info || {};
  const renewal = Date.parse(billing.next_billing_time);

  if (
    String(user.paypal.status).toUpperCase() === "ACTIVE" &&
    renewal &&
    renewal < Date.now() - RENEWAL_SETTLED_MS
  )
    return true;

  if (user.isDisabled) return false;

  const details = subscriptionLifecycle.cancellationDetails(user);
  return Boolean(
    details.cancelled && details.periodEnded && details.provider === "paypal"
  );
}

module.exports = async function processSubscriptionLifecycle() {
  let disabled = 0;
  const candidates = [];

  // Records the user as due for removal if they've passed their grace period.
  // The decision lives in models/user/removal so it matches
  // scripts/user/delete-users-to-remove.js. wasDisabled says whether the
  // account was closed before this run: one this run has only just closed is
  // left until the next run, so the customer has at least a day between the
  // closure email and the removal.
  // An account is queued only once it has been warned and the date its
  // warning gave has come (models/user/deletionWarning); confirmRemoval
  // checks again before anything is deleted.
  async function queueRemoval(user, overdue, wasDisabled) {
    const candidate = removal.removalCandidate(user, overdue);

    if (!candidate || !wasDisabled) return;

    const dueAt = removal.deletionDueAt(user, overdue);

    if (!(await deletionWarning.allowsDeletion(user.uid, dueAt))) return;

    candidates.push({
      uid: user.uid,
      email: user.email,
      reason: candidate.description,
    });
  }

  // Resolves to true when it closed the account this run
  async function processUser(user, overdue) {
    if (overdue.overdue) {
      const overdueStartedAtISO = overdue.startedAt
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

        if (!(await noticeGiven(user, overdue))) return;

        await User.disable(user);

        disabled += 1;

        // OVERDUE_CLOSURE tells both the user and the admin, so no
        // separate admin-only email is sent for the same event.
        email.OVERDUE_CLOSURE(user.uid, {
          dates: deletionDates.overdue(overdue.startedAt),
        });

        return true;
      }

      console.log(
        clfdate(),
        "Subscription lifecycle overdue phase=deletion_flow",
        user.email,
        "startedAt=" + overdueStartedAtISO
      );

      const wasDisabled = Boolean(user.isDisabled);

      if (!wasDisabled) {
        if (!(await noticeGiven(user, overdue))) return;

        await User.disable(user);
        disabled += 1;
        // This user skipped disabled_grace (e.g. the job failed to reach
        // them during that window), so this is the first time they're
        // actually disabled - tell them here instead.
        email.OVERDUE_CLOSURE(user.uid, {
          dates: deletionDates.overdue(overdue.startedAt),
        });
      }

      await queueRemoval(user, overdue, wasDisabled);

      return !wasDisabled;
    }

    const details = subscriptionLifecycle.cancellationDetails(user);

    if (!details.cancelled || !details.periodEnded) return;

    // Suspended with nothing owed because Blot took the balance and PayPal
    // would not reactivate it: paid, not suspended by hand
    // (models/user/paypalCapture)
    if (
      details.provider === "paypal" &&
      String(user.paypal.status).toUpperCase() === "SUSPENDED" &&
      (await paypalCapture.awaitingActivation(user.uid, user.paypal.id))
    ) {
      console.log(
        clfdate(),
        "Subscription lifecycle leaving open, PayPal capture awaits reactivation",
        user.email
      );
      return;
    }

    const closedBefore = Boolean(user.isDisabled);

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

    await queueRemoval(user, overdue, closedBefore);
  }

  // An overdue account is closed only a week after its reminder gave it the
  // date (models/user/overdueReminder), however long the renewal has been
  // unpaid. Until then the reminder below goes out, and the account stays
  // open.
  async function noticeGiven(user, overdue) {
    if (await overdueReminder.allowsClosure(user, overdue)) return true;

    console.log(
      clfdate(),
      "Subscription lifecycle not closing until a week after the reminder",
      user.email
    );

    return false;
  }

  // Never rejects, so the iteration over users carries on whatever happens
  // to one of them
  async function handleUser(user) {
    let overdue;

    try {
      overdue = await removal.overdueFor(user);

      // The PayPal record stored on the account can be stale (a webhook
      // missed, or saved before Blot read missed payments from it), which
      // can make a paying customer look long overdue. Before this run
      // closes or emails a PayPal account, it reads PayPal's own view,
      // saves it, and decides on that.
      if (paypalNeedsRefresh(user, overdue)) {
        await paypalWebhook().updateSubscription(user.paypal.id);

        const refreshed = await User.getById(user.uid);
        if (!refreshed) return;

        user = refreshed;
        overdue = await removal.overdueFor(user);
      }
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
    let closedNow = false;

    try {
      closedNow = Boolean(await processUser(user, overdue));
    } catch (processErr) {
      console.log(
        clfdate(),
        "Subscription lifecycle could not process user",
        user.email,
        user.uid,
        processErr
      );
    }

    // A week before a closed account is due for removal, warn the customer.
    // Only an account closed before this run: one closed just now has had
    // its closure email, and is warned on the next run. Its own try, so a
    // failure here only delays the removal, which waits for the warning.
    // Stripe and PayPal are asked first, so an account they would keep
    // isn't warned (removal.warnOfDeletion).
    try {
      const warned = await removal.warnOfDeletion(user, overdue);

      if (warned && warned.sent) {
        console.log(
          clfdate(),
          "Subscription lifecycle sent deletion warning",
          user.email
        );
      } else if (warned && warned.skipped) {
        console.log(
          clfdate(),
          "Subscription lifecycle not warning of deletion",
          user.email,
          warned.skipped
        );
      }
    } catch (warningErr) {
      console.log(
        clfdate(),
        "Subscription lifecycle could not send deletion warning",
        user.email,
        user.uid,
        warningErr
      );
    }

    // A week into an unpaid renewal, remind the customer what happens if
    // it stays unpaid, and when. The account isn't closed until a week
    // after this, so it goes to an open account in any overdue phase. Not
    // to one this run closed, which got OVERDUE_CLOSURE instead. Its own
    // try, so a failure here changes nothing above.
    if (closedNow) return;

    try {
      if (await overdueReminder.send(user)) {
        console.log(
          clfdate(),
          "Subscription lifecycle sent overdue reminder",
          user.email
        );
      }
    } catch (reminderErr) {
      console.log(
        clfdate(),
        "Subscription lifecycle could not send overdue reminder",
        user.email,
        user.uid,
        reminderErr
      );
    }
  }

  try {
    await eachUser(handleUser);
  } catch (err) {
    console.log(clfdate(), "Subscription lifecycle job failed", err);
    throw err;
  }

  // Removals a kill or an error cut short on an earlier run are finished
  // first. confirmRemoval decides what happens to each.
  try {
    const seen = new Set(candidates.map((candidate) => candidate.uid));
    for (const uid of await removal.unfinished()) {
      if (seen.has(uid)) continue;
      candidates.unshift({
        uid: uid,
        email: uid,
        reason: "finishing a removal cut short",
      });
    }
  } catch (err) {
    console.log(
      clfdate(),
      "Subscription lifecycle could not list unfinished removals",
      err
    );
  }

  const removed = [];
  const failed = [];
  const kept = [];

  // Why this run removes nothing, if it doesn't. Only production removes
  // accounts: a development stack runs this job too, against its own Redis
  // and whatever Stripe and PayPal keys its .env holds.
  let held = null;

  if (config.environment !== "production") {
    held = "Only production removes accounts, so this run removed none.";
  } else if (candidates.length > MAX_REMOVALS_PER_RUN) {
    held =
      "This run found more accounts to remove than its limit of " +
      MAX_REMOVALS_PER_RUN +
      ", so it removed none. Check the list before removing them.";
  }

  if (candidates.length && held) {
    console.log(
      clfdate(),
      "Subscription lifecycle found",
      candidates.length,
      "accounts to remove -",
      held
    );
  } else {
    // One at a time, after the scan, so deleting users doesn't change the
    // list eachUser is walking
    for (const candidate of candidates) {
      try {
        const fresh = await removal.confirmRemoval(candidate.uid);

        if (fresh.keep) {
          console.log(
            clfdate(),
            "Subscription lifecycle keeping",
            candidate.email,
            candidate.uid,
            fresh.keep
          );
          kept.push({ email: candidate.email, reason: fresh.keep });
          continue;
        }

        candidate.email = fresh.user.email;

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
    "failed=" + failed.length,
    "kept=" + kept.length
  );

  try {
    if (candidates.length && held) {
      await email.USERS_DUE_FOR_REMOVAL("", {
        users: candidates,
        count: candidates.length,
        singular: candidates.length === 1,
        held: held,
      });
    } else if (removed.length || failed.length || kept.length) {
      await email.USERS_REMOVED("", {
        removed: removed,
        failed: failed,
        kept: kept,
        count: removed.length,
        singular: removed.length === 1,
        failedCount: failed.length,
        failedSingular: failed.length === 1,
        keptCount: kept.length,
        keptSingular: kept.length === 1,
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
