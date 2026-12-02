// The sync's progress (app/sync/progress.js) reaches the status pill
// (js/global-sync.js, js/sites-sync.js) as messages on the sync status
// stream, which are text except these: "progress:" and JSON, or
// "progress:null" when the work is over. The streams' scripts hand them over;
// they must not treat one as a status. The pill combines it with the last
// status message (js/sync-summarise.js).

var PREFIX = "progress:";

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

// The progress in an element's data-progress attribute, as the server
// rendered it
function fromAttribute(el) {
  var value = el && el.getAttribute("data-progress");
  if (!value) return null;
  try {
    var state = JSON.parse(value);
    return state && typeof state === "object" ? state : null;
  } catch (e) {
    return null;
  }
}

// Applies the stored progress the page's /sync-status reports, after a stream
// reconnects: a message published while it was down is lost, which would
// leave a finished count up or an ongoing one missing. Tells the page with a
// "blot:sync-progress" event; callback gets the response's parsed JSON.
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

module.exports = {
  isProgress: isProgress,
  parse: parse,
  fromAttribute: fromAttribute,
  refresh: refresh,
};
