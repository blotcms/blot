// The sign-up form's counts for the last day and week (dashboard/sign-up/
// events.js), so a day without new customers says whether people tried to
// pay and couldn't, or didn't try
const events = require("dashboard/sign-up/events");

const line = (sum) =>
  `${sum.tried} tried to pay, ${sum.declined} declined, ${sum.failed} failed, ${sum.created} created`;

module.exports = async function () {
  const [day, week] = await Promise.all([
    events.totals(24),
    events.totals(7 * 24),
  ]);

  return {
    sign_ups: `Sign-ups in 24 hours: ${line(day)}. In 7 days: ${line(week)}.`,
  };
};
