// Dates in the viewer's own calendar: each <time data-relative datetime=…>,
// which the server renders in full ("23 Nov 2026") so that cached pages stay
// right without a script, becomes "today", "yesterday" or "3 days ago" within
// the last week, and stays in full beyond it. data-relative="capital" starts
// the word with a capital, for a heading or the start of a row.
// data-relative="elapsed" (the footer's "Updated …") says how long ago at
// any age: minutes or hours within a day, then yesterday, days, weeks and
// months. data-relative="years" (the footer's "Started …") counts the
// whole years, however many: "12 years ago".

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

function count(n, unit) {
  return n + " " + unit + (n === 1 ? "" : "s") + " ago";
}

function elapsed(date, now) {
  const minutes = Math.floor((now - date) / 60000);
  if (minutes < 0) return null;
  if (minutes < 60) return minutes < 1 ? "just now" : count(minutes, "minute");
  if (minutes < 24 * 60) return count(Math.floor(minutes / 60), "hour");
  const days = Math.max(1, calendarDay(now) - calendarDay(date));
  if (days === 1) return "yesterday";
  if (days < 7) return count(days, "day");
  if (days < 30) return count(Math.floor(days / 7), "week");
  return count(Math.max(1, Math.floor(days / 30.44)), "month");
}

function years(date, now) {
  let n = now.getFullYear() - date.getFullYear();
  if (
    now.getMonth() < date.getMonth() ||
    (now.getMonth() === date.getMonth() && now.getDate() < date.getDate())
  )
    n--;
  if (n < 1) return null;
  return count(n, "year");
}

document.querySelectorAll("time[data-relative]").forEach(function (time) {
  const date = parse(time.getAttribute("datetime") || "");
  if (isNaN(date)) return;
  const mode = time.getAttribute("data-relative");
  let text =
    mode === "elapsed"
      ? elapsed(date, new Date())
      : mode === "years"
        ? years(date, new Date())
        : label(date, new Date());
  if (!text) return;
  if (mode === "capital") text = text.charAt(0).toUpperCase() + text.slice(1);
  time.textContent = text;
});

// The Updates page's Done list: "Done today" or "Done yesterday" over the
// latest day's changes, rather than "Done" with a "Today" or "Yesterday"
// heading under it. Earlier days keep theirs
// (the Updates page, and "What we're working on" on About and the homepage)
document.querySelectorAll("[data-done-heading]").forEach(function (done) {
  const first = done.parentElement.querySelector(".news-day");
  const firstTime = first && first.querySelector("time[data-relative]");
  const when = firstTime && firstTime.textContent;
  if (when !== "Today" && when !== "Yesterday") return;
  done.textContent = "Done " + when.toLowerCase();
  first.hidden = true;
});
