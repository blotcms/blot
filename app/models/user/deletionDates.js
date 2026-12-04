var prettyDate = require("helper/prettyDate");
var subscriptionLifecycle = require("./subscriptionLifecycle");

// Required when used, so the warning's email module isn't loaded with
// models/user, which loads this file
function deletionWarning() {
  return require("./deletionWarning");
}

// A date already past is shown as today, since the daily lifecycle run acts
// on its next pass. Except on an account that has closed: that says when.
// Once the customer has been warned of this deletion, the date the warning
// gave, which Blot keeps to (models/user/deletionWarning).
function pretty(schedule, now, closed, warning) {
  var deletesAt = Math.max(schedule.deletesAt, now);

  if (warning && deletionWarning().matches(warning, schedule.deletesAt, now))
    deletesAt = Math.max(deletesAt, warning.deleteAfter);

  return {
    closes: prettyDate(
      closed ? schedule.closesAt : Math.max(schedule.closesAt, now)
    ),
    deletion: prettyDate(deletesAt),
  };
}

// The dates the dashboard and the emails give for a cancelled account: when
// it closes and when Blot deletes it. Null if the account isn't cancelled.
// warning is the account's deletion warning record, if it has one.
function cancelled(user, now, warning) {
  now = now || Date.now();

  var schedule = subscriptionLifecycle.cancelledSchedule(user, now);

  return schedule
    ? pretty(schedule, now, Boolean(user.isDisabled), warning)
    : null;
}

// The same for an account whose renewal failed at startedAtMs (now if not
// known, as when the payment has only just failed)
function overdue(startedAtMs, now, warning) {
  now = now || Date.now();

  return pretty(
    subscriptionLifecycle.overdueSchedule(startedAtMs || now),
    now,
    false,
    warning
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
