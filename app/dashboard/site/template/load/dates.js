const moment = require("moment");
require("moment-timezone");

const displays = [
  "D/M/Y",
  "M/D/Y",
  "Y/M/D",
  "MMMM D, Y",
  "MMMM D, Y [at] h:mma",
  "D MMMM Y",
  "Y-MM-DD",
  "Y-MM-DD HH:mm",
];

module.exports = function (req, res, next) {
  const date_display = req.template.locals.date_display;
  const hide_dates = req.template.locals.hide_dates;
  const hideDatesValue = "__hide_dates__";

  res.locals.hide_dates_value = hideDatesValue;

  if (date_display) {
    const displayFormats = [];

    // Hidden through hide_dates, so only where the template has that
    if (hide_dates !== undefined) {
      displayFormats.push({
        value: hideDatesValue,
        selected: hide_dates ? "selected" : "",
        date: "Hide dates",
      });
    }

    // A format of the template's own goes first
    const formats = displays.includes(date_display)
      ? displays
      : [String(date_display), ...displays];

    formats.forEach(function (display) {
      const now = moment.utc(Date.now()).tz(req.blog.timeZone).format(display);

      displayFormats.push({
        value: display,
        selected:
          !hide_dates && display === String(date_display) ? "selected" : "",
        date: now,
      });
    });

    res.locals.displayFormats = displayFormats;
  } else {
    res.locals.displayFormats = false;
  }

  res.locals.show_hide_dates = hide_dates !== undefined;
  res.locals.hide_dates = hide_dates;

  res.locals.show_date_options = !!res.locals.displayFormats.length;

  next();
};
