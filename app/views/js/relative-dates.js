// Dates in the viewer's own calendar: each <time data-relative datetime=…>,
// which the server renders in full ("23 Nov 2026") so that cached pages stay
// right without a script, becomes "today", "yesterday" or "3 days ago" within
// the last week, and stays in full beyond it. data-relative="capital" starts
// the word with a capital, for a heading or the start of a row.

function calendarDay(date) {
  return Math.round(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000
  );
}

// A date alone ("2026-11-23") is that calendar day wherever the viewer is
function parse(value) {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) return new Date(+day[1], +day[2] - 1, +day[3]);
  return new Date(value);
}

function label(date, now) {
  const days = calendarDay(now) - calendarDay(date);
  if (days < 0 || days > 6) return null;
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return days + " days ago";
}

document.querySelectorAll("time[data-relative]").forEach(function (time) {
  const date = parse(time.getAttribute("datetime") || "");
  if (isNaN(date)) return;
  let text = label(date, new Date());
  if (!text) return;
  if (time.getAttribute("data-relative") === "capital")
    text = text.charAt(0).toUpperCase() + text.slice(1);
  time.textContent = text;
});

// The Updates page's Done list: "Done today" over today's changes, rather
// than "Done" with a "Today" heading under it. Earlier days keep theirs
const done = document.querySelector("[data-done-heading]");
const first = done && done.nextElementSibling;
const firstTime = first && first.querySelector("time[data-relative]");
if (firstTime && firstTime.textContent === "Today") {
  done.textContent = "Done today";
  first.hidden = true;
}
