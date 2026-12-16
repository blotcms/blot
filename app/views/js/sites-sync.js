// Keeps the Sites list's Sync column live: one stream (/sites/status) for
// every site, each message naming its site. The server renders the column;
// this updates a row as its site syncs.

const ReconnectingEventSource = require("./reconnecting-event-source.js");

const summarise = require("./sync-summarise.js");
const syncProgress = require("./sync-progress.js");

function span(className, text) {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

// One polite live region for the page: told only when a site finishes
// syncing or fails, not on every progress message
function announce(cell, state) {
  const region = document.getElementById("sites-sync-announcer");
  if (!region) return;
  const name =
    cell.getAttribute("data-site-name") || cell.getAttribute("data-sites-sync");
  // Clear first so the same message is read again if it repeats
  region.textContent = "";
  region.textContent = name + (state === "synced" ? " synced" : " sync failed");
}

// A row's pill shows its site's last status message and its progress
// together (js/sync-summarise.js); each is kept on the cell
function render(cell) {
  let summary = summarise(cell.syncMessage, cell.syncProgress);

  // A client health issue the server rendered (Reconnect required, Folder
  // missing) outlasts any sync message: only a sync in progress shows over
  // it, and it comes back afterwards. A reload says whether it has cleared.
  if (cell.healthIssue && summary.state !== "syncing") {
    summary = { state: "error", label: cell.healthIssue.textContent };
  }
  const previous = cell.className;
  const text = cell.querySelector(".sites-sync__text");
  const hasProgress = summary.progress !== undefined;

  cell.className =
    "sites-sync is-" + summary.state + (hasProgress ? " has-progress" : "");
  if (hasProgress) cell.style.setProperty("--progress", summary.progress + "%");
  else cell.style.removeProperty("--progress");

  if (
    (summary.state === "synced" || summary.state === "error") &&
    previous.indexOf("is-" + summary.state) === -1
  ) {
    announce(cell, summary.state);
  }

  if (!text) return;
  text.textContent = "";

  if (summary.state === "syncing") {
    text.appendChild(span("sites-sync__label", summary.text || summary.label));
    text.appendChild(span("global-sync__count", summary.count || ""));
  } else if (summary.state === "synced") {
    text.textContent = "Just now";
    // Sorting by this column puts the site first again
    const td = cell.closest("td");
    if (td) td.setAttribute("data-sort-value", String(Date.now()));
  } else if (cell.healthIssue) {
    text.appendChild(cell.healthIssue.cloneNode(true));
  } else {
    text.textContent = summary.label;
  }
}

document.addEventListener("DOMContentLoaded", function () {
  const cells = document.querySelectorAll("[data-sites-sync]");
  if (!cells.length) return;

  const byHandle = {};
  cells.forEach(function (cell) {
    byHandle[cell.getAttribute("data-sites-sync")] = cell;
    // What the server rendered the row from
    cell.syncMessage = cell.getAttribute("data-message") || "Synced";
    cell.syncProgress = syncProgress.fromAttribute(cell);
    const issue = cell.querySelector(".sites-sync__issue");
    cell.healthIssue = issue ? issue.cloneNode(true) : null;
  });

  const stream = new ReconnectingEventSource("/sites/status");

  stream.onmessage = function (event) {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch (e) {
      return;
    }
    const cell = byHandle[data.handle];
    if (!cell) return;

    // The progress, not a status (js/sync-progress.js)
    if (syncProgress.isProgress(data.message)) {
      const progress = syncProgress.parse(data.message);
      // The snapshot each connection sends says "nothing running" for every
      // idle site: that is no sync, so the row keeps its date and sort value
      if (!progress && !cell.syncProgress) return;
      cell.syncProgress = progress;
    } else {
      cell.syncMessage = data.message || "Synced";
    }

    render(cell);
  };

  window.addEventListener("beforeunload", function () {
    stream.close();
  });
});
