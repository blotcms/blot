var prettyDate = require("helper/prettyDate");
var subscriptionLifecycle = require("./subscriptionLifecycle");

// A date already past is shown as today: the daily lifecycle run deletes
// the account on its next pass
function pretty(schedule, now) {
  return {
    closes: prettyDate(Math.max(schedule.closesAt, now)),
    deletion: prettyDate(Math.max(schedule.deletesAt, now)),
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
};
