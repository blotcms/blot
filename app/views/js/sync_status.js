const ReconnectingEventSource = require("./reconnecting-event-source.js");
const syncProgress = require("./sync-progress.js");

var THROTTLE_DELAY = 2000; // ms

var inFlight = false;
var nextAt = 0;
var timerId = null;
var pendingWhileHidden = false;
var evtSource = null;
var shouldReload = false;
var lastRawMessage = null;
var adoptFetchedStatus = false;
var messageCount = 0;
var PROGRESS_MESSAGE_RE = /^\((\d+)\/(\d+)\)\s*(.*)$/;

function q(sel) {
  return document.querySelector(sel);
}

function parseSyncStatusMessage(message) {
  var match = (message || "").match(PROGRESS_MESSAGE_RE);

  if (!match) {
    return {
      hasProgress: false,
      text: message || "",
      current: 0,
      total: 0,
      percent: 0,
    };
  }

  var current = parseInt(match[1], 10);
  var total = parseInt(match[2], 10);
  var percent = total > 0 ? (current / total) * 100 : 0;

  percent = Math.max(0, Math.min(100, percent));

  return {
    hasProgress: true,
    text: match[3] || "",
    current: current,
    total: total,
    percent: percent,
  };
}

// Status messages that name a file carry its whole path; the status line
// shows just the file's name, with a plainer verb where the message has
// one. The activity log keeps the full message.
var SHORT_VERBS = [
  ["Transferring to iCloud ", "Copying "],
  ["Creating directory in iCloud ", "Creating folder "],
  ["Removing from iCloud ", "Removing "],
  ["Removing local item ", "Removing "],
  ["Syncing ", "Syncing "],
  ["Transferring ", "Copying "],
  ["Downloading ", "Downloading "],
  ["Checking ", "Checking "],
  ["Removing ", "Removing "],
];

function shortenSyncingFilename(message) {
  for (var i = 0; i < SHORT_VERBS.length; i++) {
    var prefix = SHORT_VERBS[i][0];
    if (message.startsWith(prefix + "/")) {
      var path = message.slice(prefix.length).replace(/\/+$/, "");
      return SHORT_VERBS[i][1] + path.split("/").pop();
    }
  }

  return message;
}

function renderSyncStatusMessage(message) {
  var statusContainer = q(".sync-status");
  if (!statusContainer) return;

  var statusText = q(".sync-status-text");
  if (!statusText) return;

  // The server rendered a client health issue in place of the sync status.
  // Live messages must not overwrite it; it clears when the page fragment
  // is re-fetched (see loadFolder) after the client recovers.
  if (statusContainer.hasAttribute("data-health")) return;

  if (typeof message === "undefined") {
    // Re-apply the last raw status we were given. We must not read it back
    // from statusText.innerText, because the render below replaces that with
    // the shortened text (the "(current/total)" progress prefix stripped).
    // Re-parsing the shortened text would report no progress and reset the
    // bar to 0% on every subsequent no-argument render.
    message =
      lastRawMessage !== null ? lastRawMessage : statusText.innerText || "";
  }

  // Remember the raw, unshortened status so later no-argument renders can
  // recover the progress prefix.
  lastRawMessage = message;

  var parsed = parseSyncStatusMessage(message);
  var visibleMessage = shortenSyncingFilename(parsed.text);
  var dashboardStatus = statusContainer.closest(".site-dashboard-status");
  var syncSource =
    dashboardStatus && dashboardStatus.getAttribute("data-sync-source");

  if (syncSource && parsed.text === "Synced") {
    visibleMessage = "Synced from " + syncSource;
  }

  var progressBar = q(".sync-status-progress-bar");
  var progressLabel = q(".sync-status-progress-label");
  // Folder footer stays a single compact status line. Drive/iCloud syncs still
  // emit "(n/m) ..." messages; show the text, but never expand into a bar here.
  var hideProgress = !!statusContainer.closest(".status-link");

  statusText.innerText = visibleMessage;

  if (parsed.hasProgress && !hideProgress) {
    var roundedPercent = Math.round(Math.max(0, Math.min(100, parsed.percent)));

    statusContainer.classList.add("has-progress");
    if (progressBar) setProgressWidth(progressBar, roundedPercent);
    // The bar shows the proportion; the label says how much work that is
    if (progressLabel)
      progressLabel.innerText =
        parsed.total > 0
          ? parsed.current.toLocaleString() +
            " of " +
            parsed.total.toLocaleString() +
            (parsed.total === 1 ? " file" : " files")
          : "";
  } else {
    statusContainer.classList.remove("has-progress");
    if (progressBar) progressBar.style.width = "0%";
    if (progressLabel) progressLabel.innerText = "";
  }

  updateContainerClass();
}

// A bar the page has just swapped in (a live re-render) starts at 0%; put it
// straight at its width, so it doesn't slide up from nothing on every
// re-render, and animate only the moves after that
function setProgressWidth(bar, percent) {
  if (!bar.hasAttribute("data-shown")) {
    bar.setAttribute("data-shown", "");
    bar.style.transition = "none";
    bar.style.width = percent + "%";
    void bar.offsetWidth;
    bar.style.transition = "";
    return;
  }

  bar.style.width = percent + "%";
}

function updateContainerClass() {
  var statusContainer = q(".sync-status");
  var statusTextElement = q(".sync-status-text");
  var statusText = statusTextElement ? statusTextElement.innerText || "" : "";

  if (!statusContainer) return;

  if (statusText.startsWith("Synced")) {
    statusContainer.classList.remove("syncing", "error");
    statusContainer.classList.add("synced");
  } else if (statusText.startsWith("Error")) {
    statusContainer.classList.remove("syncing", "synced");
    statusContainer.classList.add("error");
  } else {
    statusContainer.classList.remove("synced", "error");
    statusContainer.classList.add("syncing");
  }
}

// A page whose live region changes in a few big steps (the iCloud setup)
// can ask to re-render sooner than a folder listing would, with
// data-throttle (ms) on its .live-updates
function throttleDelay() {
  var live = q(".live-updates");
  var ms = live && parseInt(live.getAttribute("data-throttle"), 10);
  return ms > 0 ? ms : THROTTLE_DELAY;
}

function scheduleLoad() {
  if (document.visibilityState === "hidden") {
    pendingWhileHidden = true;
    return;
  }

  // A load already running or already scheduled picks this up afterwards.
  // Without this, a message that arrived mid-load set a 0 ms timer whose
  // runLoad() returned at once, and the re-render it asked for was lost
  if (timerId || inFlight) {
    shouldReload = true;
    return;
  }

  var now = Date.now();
  var when = Math.max(nextAt, now);

  if (!inFlight && now >= nextAt) {
    runLoad();
  } else {
    timerId = setTimeout(function () {
      timerId = null;
      runLoad();
    }, when - now);
  }
}

function runLoad() {
  if (inFlight) return;
  inFlight = true;
  var started = Date.now();

  loadFolder(function done() {
    inFlight = false;
    nextAt = started + throttleDelay();
    // If events piled up, one schedule() coalesces them.
    if (shouldReload) {
      shouldReload = false;
      scheduleLoad();
    }
  });
}

// Replacing .live-updates would destroy a focused row link or an open row
// menu's trigger, so hold the latest HTML until focus has left the container
// and no menu is open, then apply it.
var pendingLiveHTML = null;
var pendingLiveTimer = null;

function liveUpdatesBusy(node) {
  return (
    node.contains(document.activeElement) ||
    !!node.querySelector('[aria-expanded="true"]')
  );
}

function swapLiveUpdates(node, html) {
  if (liveUpdatesBusy(node)) {
    pendingLiveHTML = html;
    if (!pendingLiveTimer) {
      pendingLiveTimer = setInterval(function () {
        var current = q(".live-updates");
        if (!current || pendingLiveHTML === null) {
          clearInterval(pendingLiveTimer);
          pendingLiveTimer = null;
          return;
        }
        if (liveUpdatesBusy(current)) return;
        clearInterval(pendingLiveTimer);
        pendingLiveTimer = null;
        var latest = pendingLiveHTML;
        pendingLiveHTML = null;
        if (current.innerHTML !== latest) swapLiveUpdates(current, latest);
      }, 300);
    }
    return;
  }

  pendingLiveHTML = null;
  node.innerHTML = html;

  try {
    window.sortTable();
  } catch (e) {
    console.error(e);
  }
  try {
    window.initCopyButtons();
  } catch (e) {
    console.error(e);
  }
  try {
    renderSyncStatusMessage();
  } catch (e) {
    console.error(e);
  }
}

function loadFolder(callback) {
  var xhr = new XMLHttpRequest();
  var messagesAtStart = messageCount;

  xhr.onreadystatechange = function () {
    if (xhr.readyState === 4) {
      if (xhr.status === 200) {
        var parser = new DOMParser();
        var xml = parser.parseFromString(xhr.responseText, "text/html");

        // After a reconnect the status we last heard is stale, and renders
        // use it in preference to the fetched text, so adopt the fetched one.
        var fetchedStatusText = null;
        // A stream message that arrived after this fetch began is newer than
        // the fetched snapshot, so keep it.
        if (adoptFetchedStatus) {
          adoptFetchedStatus = false;
          var fetchedStatus = xml.querySelector(".sync-status-text");
          if (fetchedStatus && messageCount === messagesAtStart) {
            fetchedStatusText = fetchedStatus.textContent.trim();
            lastRawMessage = fetchedStatusText;
          }
        }

        var currentNode = q(".live-updates");
        var newNode = xml.querySelector(".live-updates");

        if (currentNode && newNode) {
          var currentState = currentNode.innerHTML;
          var newState = newNode.innerHTML;

          if (newState !== currentState) {
            swapLiveUpdates(currentNode, newState);
          } else {
            pendingLiveHTML = null;
          }
        }

        // On pages like the folder footer, the .sync-status line lives
        // outside .live-updates so the syncing/synced animation (driven by
        // classes toggled in place by renderSyncStatusMessage) isn't wiped
        // out by an innerHTML swap on every load. But that also means a
        // health issue appearing/clearing on the server (data-health added,
        // removed or changed) never reaches this element via the diff
        // above. Swap it in on its own, only when the health state itself
        // differs, so the animated classes are left alone the rest of the
        // time.
        try {
          var currentStatus = q(".sync-status");
          var newStatus = xml.querySelector(".sync-status");
          var statusIsLive =
            currentNode && currentStatus && currentNode.contains(currentStatus);

          if (currentStatus && newStatus && !statusIsLive) {
            var oldHealth = currentStatus.hasAttribute("data-health")
              ? currentStatus.getAttribute("data-health")
              : null;
            var newHealth = newStatus.hasAttribute("data-health")
              ? newStatus.getAttribute("data-health")
              : null;

            if (oldHealth !== newHealth) {
              var importedStatus = document.importNode(newStatus, true);
              currentStatus.replaceWith(importedStatus);
              renderSyncStatusMessage();
            }
          }
        } catch (e) {
          console.error(e);
        }

        // The folder header's health badge lives outside .live-updates too
        // (it's above the file table), so it needs the same treatment: swap
        // its contents in from the fetched doc whenever they differ, rather
        // than relying on the .live-updates diff above.
        try {
          var currentBadge = q(".header-health-badge");
          var newBadge = xml.querySelector(".header-health-badge");

          if (
            currentBadge &&
            newBadge &&
            currentBadge.innerHTML !== newBadge.innerHTML
          ) {
            currentBadge.innerHTML = newBadge.innerHTML;
          }
        } catch (e) {
          console.error(e);
        }

        // Outside .live-updates the swaps above leave the status text alone
        if (fetchedStatusText !== null) {
          try {
            renderSyncStatusMessage(fetchedStatusText);
          } catch (e) {
            console.error(e);
          }
        }
      } else {
        console.error("Failed to load folder:", xhr.status);
      }
      callback();
    }
  };

  xhr.open("GET", window.location.href, true);
  xhr.send();
}

function attachSSE() {
  // Pages with live parts but no status line of their own (the overview)
  // stream through the page's sync status at the top right
  var statusContainer =
    q(".sync-status") || (q(".live-updates") && q(".global-sync"));
  if (!statusContainer) return;

  renderSyncStatusMessage();

  var syncStatusURL = statusContainer.getAttribute("data-sync-status-url");
  if (!syncStatusURL) {
    console.error("No sync status URL provided.");
    return;
  }

  if (evtSource) evtSource.close();
  evtSource = new ReconnectingEventSource(syncStatusURL);
  // js/global-sync.js listens rather than opening a second stream
  window.__blotSyncStream = true;

  // A message published while the stream was down is lost (the server sends
  // no state on connect), so load again whenever it re-opens after a drop.
  // The first open is skipped: the page was just rendered.
  var hasOpened = false;
  evtSource.onopen = function () {
    if (hasOpened) {
      adoptFetchedStatus = true;
      scheduleLoad();
      syncProgress.refresh();
    }
    hasOpened = true;
  };

  evtSource.onmessage = function (event) {
    var message = event.data || "";

    // The progress bar's state, not a status (js/sync-progress.js)
    if (syncProgress.isProgress(message)) {
      document.dispatchEvent(
        new CustomEvent("blot:sync-progress", {
          detail: syncProgress.parse(message),
        })
      );
      return;
    }

    messageCount++;

    document.dispatchEvent(
      new CustomEvent("blot:sync-status", { detail: message })
    );

    renderSyncStatusMessage(message);

    if (q(".live-updates")) {
      scheduleLoad();
    }
  };
}

// One-time listeners
document.addEventListener("visibilitychange", function () {
  if (document.visibilityState === "visible" && pendingWhileHidden) {
    pendingWhileHidden = false;
    scheduleLoad();
  }
});

window.addEventListener("beforeunload", function () {
  if (evtSource) evtSource.close();
});

// First attach on initial load
document.addEventListener("DOMContentLoaded", function () {
  attachSSE();
});
