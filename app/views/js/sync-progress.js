// The progress bar of a large sync or build: under the top bar of every site
// page (partials/sync-progress.html) and in each row of the Sites list. The
// server renders it from the blog's progress hash (app/sync/progress.js);
// this keeps it live from the sync status stream, whose messages are text
// except these, which are "progress:" and JSON ("progress:null" when the work
// is over). The streams' scripts (sync_status.js, global-sync.js,
// sites-sync.js) hand them over; they must not treat one as a status.
//
// The bar moves with every message. Its text is read aloud (aria-live), so
// the page's text changes at most every TEXT_MS, and when the work starts,
// changes phase or ends. summary() mirrors sync/progress.js.

var PREFIX = "progress:";
var TEXT_MS = 12 * 1000;
var MIN_ESTIMATE_DONE = 10;
var MIN_ESTIMATE_MS = 10 * 1000;

function isProgress(message) {
  return typeof message === "string" && message.indexOf(PREFIX) === 0;
}

// The progress in a message: an object, or null once the work is over
function parse(message) {
  try {
    var state = JSON.parse(message.slice(PREFIX.length));
    return state && typeof state === "object" ? state : null;
  } catch (e) {
    return null;
  }
}

function number(n) {
  return Number(n).toLocaleString("en-US");
}

function timeLeft(state, now) {
  var elapsed = now - state.startedAt;
  if (state.done < MIN_ESTIMATE_DONE || elapsed < MIN_ESTIMATE_MS) return "";

  var ms = (elapsed / state.done) * (state.total - state.done);
  var minutes = Math.round(ms / 60000);

  if (ms < 45 * 1000) return "less than a minute left";
  if (minutes < 60) return "about " + Math.max(1, minutes) + " min left";

  var hours = Math.round(ms / 3600000);
  return "about " + hours + (hours === 1 ? " hour" : " hours") + " left";
}

function summary(state, now) {
  now = now || Date.now();

  if (state.phase === "syncing" && state.total) {
    return {
      indeterminate: false,
      value: state.done,
      max: state.total,
      label:
        "Syncing changes — " +
        number(state.done) +
        " of " +
        number(state.total),
    };
  }

  if (state.phase === "syncing") {
    return {
      indeterminate: true,
      label:
        "Syncing changes — " +
        number(state.done) +
        (state.done === 1 ? " file" : " files") +
        " so far",
    };
  }

  var left = timeLeft(state, now);
  return {
    indeterminate: false,
    value: state.done,
    max: state.total,
    label:
      "Building posts — " +
      number(state.done) +
      " of " +
      number(state.total) +
      (left ? ", " + left : ""),
  };
}

function setBar(bar, shown) {
  if (shown.indeterminate) {
    bar.removeAttribute("value");
    bar.removeAttribute("max");
  } else {
    bar.setAttribute("max", String(shown.max));
    bar.setAttribute("value", String(shown.value));
  }
}

var lastText = { phase: null, at: 0 };

// The page's bar, and its text no more than every TEXT_MS
function applyPage(state) {
  var root = document.querySelector("[data-sync-progress]");
  if (!root) return;

  var bar = root.querySelector("progress");
  var text = root.querySelector(".sync-progress__text");

  if (!state) {
    root.classList.add("is-idle");
    lastText = { phase: null, at: 0 };
    return;
  }

  var shown = summary(state);
  var now = Date.now();

  if (bar) setBar(bar, shown);

  if (
    text &&
    (root.classList.contains("is-idle") ||
      lastText.phase !== state.phase ||
      now - lastText.at >= TEXT_MS)
  ) {
    text.textContent = shown.label;
    lastText = { phase: state.phase, at: now };
  }

  root.classList.remove("is-idle");
}

// One row of the Sites list: its text isn't a live region (the list would
// chatter), so it follows every message
function applyRow(row, state) {
  if (!row) return;

  var bar = row.querySelector("progress");
  var text = row.querySelector(".sites-progress__text");

  if (!state) {
    row.classList.add("is-idle");
    return;
  }

  var shown = summary(state);
  if (bar) setBar(bar, shown);
  if (text) text.textContent = shown.label;
  row.classList.remove("is-idle");
}

// Applies the stored progress the page's /sync-status reports, after a stream
// reconnects: a message published while it was down is lost, which would
// leave a finished bar up or an ongoing one missing. callback gets the
// response's parsed JSON, if there is one.
function refresh(callback) {
  var el = document.querySelector("[data-sync-summary-url]");
  if (!el) return;

  var xhr = new XMLHttpRequest();
  xhr.open("GET", el.getAttribute("data-sync-summary-url"));
  xhr.setRequestHeader("Accept", "application/json");
  xhr.onload = function () {
    try {
      if (xhr.status !== 200) return;
      var data = JSON.parse(xhr.responseText);
      document.dispatchEvent(
        new CustomEvent("blot:sync-progress", { detail: data.progress || null })
      );
      if (callback) callback(data);
    } catch (e) {}
  };
  xhr.send();
}

document.addEventListener("blot:sync-progress", function (event) {
  applyPage(event.detail);
});

module.exports = {
  isProgress: isProgress,
  parse: parse,
  summary: summary,
  applyPage: applyPage,
  applyRow: applyRow,
  refresh: refresh,
  // Whether the page shows a bar now, so a stream stays open for it
  isShown: function () {
    var root = document.querySelector("[data-sync-progress]");
    return !!root && !root.classList.contains("is-idle");
  },
};
