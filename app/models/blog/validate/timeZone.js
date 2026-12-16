const ensure = require("../../../helper/ensure");

const moment = require("moment");
require("moment-timezone");

module.exports = async function validateTimeZone(blogID, timeZone) {
  ensure(blogID, "string").and(timeZone, "string");

  timeZone = timeZone.trim();

  if (!timeZone) return "UTC";

  if (moment.tz.zone(timeZone)) return timeZone;

  return "UTC";
};
