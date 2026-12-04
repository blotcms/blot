var prettyDate = require("helper/prettyDate");
var subscriptionLifecycle = require("./subscriptionLifecycle");

var DAY_MS = 24 * 60 * 60 * 1000;

// Blot deletes accounts in its daily lifecycle run, and never one it closed
// in the same run, so a deletion date already past is really the next run
var EARLIEST_MS = DAY_MS;

function pretty(schedule, now) {
  return {
    closes: prettyDate(Math.max(schedule.closesAt, now)),
    deletion: prettyDate(Math.max(schedule.deletesAt, now + EARLIEST_MS)),
  };
}

// The dates the dashboard and the emails give for a cancelled account: when
// it closes and when Blot deletes it. Null if the account isn't cancelled.
function cancelled(user, now) {
  now = now || Date.now();

  var schedule = subscriptionLifecycle.cancelledSchedule(user, now);

  return schedule ? pretty(schedule, now) : null;
}

// The same for an account whose renewal failed at startedAtMs (now if not
// known, as when the payment has only just failed)
function overdue(startedAtMs, now) {
  now = now || Date.now();

  return pretty(subscriptionLifecycle.overdueSchedule(startedAtMs || now), now);
}

module.exports = {
  cancelled: cancelled,
  overdue: overdue,
  EARLIEST_MS: EARLIEST_MS,
};
