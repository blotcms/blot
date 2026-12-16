const prettyDate = require("../../helper/prettyDate");
const subscriptionLifecycle = require("./subscriptionLifecycle");

// Required when used, so the warning's email module isn't loaded with
// models/user, which loads this file
function deletionWarning() {
  return require("./deletionWarning");
}

const DAY_MS = 24 * 60 * 60 * 1000;

// A date already past is shown as today, since the daily lifecycle run acts
// on its next pass. Except on an account that has closed: that says when.
// closesNotBefore, if given, is the earliest the account may close (an
// overdue one closes no sooner than a week after its reminder).
// The deletion is never sooner than the run after the closure warns the
// account, plus the week that warning gives (models/user/deletionWarning).
// Once the customer has been warned of this deletion, the date the warning
// gave, which Blot keeps to.
function pretty(schedule, now, closed, warning, closesNotBefore) {
  const closesAt = closed
    ? schedule.closesAt
    : Math.max(schedule.closesAt, now, closesNotBefore || 0);

  let deletesAt = Math.max(schedule.deletesAt, now);

  if (warning && deletionWarning().matches(warning, schedule.deletesAt, now))
    deletesAt = Math.max(deletesAt, warning.deleteAfter);
  else
    deletesAt = Math.max(
      deletesAt,
      Math.max(closesAt, now) + DAY_MS + deletionWarning().WARNING_MS
    );

  return {
    closes: prettyDate(closesAt),
    deletion: prettyDate(deletesAt),
  };
}

// The dates the dashboard and the emails give for a cancelled account: when
// it closes and when Blot deletes it. Null if the account isn't cancelled.
// warning is the account's deletion warning record, if it has one.
function cancelled(user, now, warning) {
  now = now || Date.now();

  const schedule = subscriptionLifecycle.cancelledSchedule(user, now);

  return schedule
    ? pretty(schedule, now, Boolean(user.isDisabled), warning)
    : null;
}

// The same for an account whose renewal fell overdue at startedAtMs (now if
// not known, as when the payment has only just failed), closing no sooner
// than closesNotBefore if given
function overdue(startedAtMs, now, warning, closesNotBefore) {
  now = now || Date.now();

  return pretty(
    subscriptionLifecycle.overdueSchedule(startedAtMs || now),
    now,
    false,
    warning,
    closesNotBefore
  );
}

// cancelled and overdue for a closed account, reading its deletion warning
// first, so a page shows the date the warning gave
async function cancelledFor(user, now) {
  return cancelled(user, now, await deletionWarning().record(user.uid));
}

async function overdueFor(user, startedAtMs, now) {
  return overdue(startedAtMs, now, await deletionWarning().record(user.uid));
}

module.exports = {
  cancelled: cancelled,
  cancelledFor: cancelledFor,
  overdue: overdue,
  overdueFor: overdueFor,
};
