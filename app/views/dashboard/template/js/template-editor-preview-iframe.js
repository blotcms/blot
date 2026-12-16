const previewIframeContainer = document.querySelector(".iframe-container");

if (previewIframeContainer) {
  const previewOrigin =
    previewIframeContainer.getAttribute("data-origin") || "";
  let iframe = previewIframeContainer.querySelector("iframe");
  const viewToggle = document.querySelector("[data-view-toggle]");
  const viewButtons = viewToggle ? viewToggle.querySelectorAll("button") : null;
  const previewLink = document.querySelector("a[data-preview-link]");

  const updateIframeContainerWidth = function () {
    document.documentElement.style.setProperty(
      "--iframe-container-width",
      previewIframeContainer.offsetWidth
    );
  };

  updateIframeContainerWidth();
  if (typeof window.ResizeObserver === "function") {
    const previewIframeResizeObserver = new window.ResizeObserver(
      updateIframeContainerWidth
    );
    previewIframeResizeObserver.observe(previewIframeContainer);
  } else {
    window.addEventListener("resize", updateIframeContainerWidth);
  }

  if (!iframe || !previewOrigin) {
    return;
  }

  iframe.addEventListener("load", function () {
    previewIframeContainer.classList.add("loaded");
  });

  let localStorageAvailable = false;
  try {
    localStorageAvailable = typeof window.localStorage !== "undefined";
  } catch (err) {
    localStorageAvailable = false;
  }

  const VIEW_MODE_STORAGE_KEY = "template-preview-view-mode";

  const storageKey = localStorageAvailable
    ? "template-preview-path:" + previewOrigin
    : null;
  const viewModeStorageKey = localStorageAvailable
    ? VIEW_MODE_STORAGE_KEY
    : null;

  const normalizePath = function normalizePath(path) {
    if (!path || typeof path !== "string") return "";
    let trimmed = path.trim();
    if (!trimmed) return "";
    if (trimmed.indexOf("://") !== -1) return "";
    if (trimmed.charAt(0) !== "/") {
      trimmed = "/" + trimmed;
    }
    return trimmed;
  };

  // The same state in cookies, which the server reads to render the preview
  // as the visitor left it (app/dashboard/site/template/preview-state.js)
  const writeCookie = function writeCookie(name, value) {
    try {
      document.cookie =
        name +
        "=" +
        encodeURIComponent(value) +
        "; path=/sites; samesite=lax; max-age=" +
        (value ? 31536000 : 0);
    } catch (err) {}
  };

  const writeStoredPath = function writeStoredPath(path) {
    writeCookie("template-preview-path", path ? previewOrigin + path : "");
    if (!storageKey || !localStorageAvailable) return;
    try {
      if (path) {
        window.localStorage.setItem(storageKey, path);
      } else {
        window.localStorage.removeItem(storageKey);
      }
    } catch (err) {}
  };

  const readStoredPath = function readStoredPath() {
    if (!storageKey || !localStorageAvailable) return "";
    try {
      const value = window.localStorage.getItem(storageKey);
      return normalizePath(value);
    } catch (err) {
      return "";
    }
  };

  const isValidViewMode = function isValidViewMode(mode) {
    return mode === "desktop" || mode === "mobile";
  };

  const writeStoredViewMode = function writeStoredViewMode(mode) {
    writeCookie(VIEW_MODE_STORAGE_KEY, isValidViewMode(mode) ? mode : "");
    if (!viewModeStorageKey || !localStorageAvailable) return;
    if (!isValidViewMode(mode)) {
      try {
        window.localStorage.removeItem(viewModeStorageKey);
      } catch (err) {}
      return;
    }
    try {
      window.localStorage.setItem(viewModeStorageKey, mode);
    } catch (err) {}
  };

  const readStoredViewMode = function readStoredViewMode() {
    if (!viewModeStorageKey || !localStorageAvailable) return "";
    try {
      const value = window.localStorage.getItem(viewModeStorageKey);
      if (!isValidViewMode(value)) {
        window.localStorage.removeItem(viewModeStorageKey);
        return "";
      }
      return value;
    } catch (err) {
      return "";
    }
  };

  const updatePreviewLink = function updatePreviewLink(path) {
    if (!previewLink) return;
    let href = previewOrigin;
    if (path) {
      href += path;
    }
    previewLink.href = href;
  };

  let storedPath = readStoredPath();
  const pathname = URL.parse(iframe.getAttribute("src")).pathname;
  // The page the visitor is on in the preview, with its query string
  let currentPath = storedPath || pathname;

  // The server renders the saved page into the iframe's address when the
  // cookie has it; this covers a path only localStorage holds
  if (storedPath) {
    // A path on the preview host only, whatever localStorage holds
    let storedUrl = null;
    try {
      storedUrl = new URL(storedPath, previewOrigin);
    } catch (err) {}
    if (!storedUrl || storedUrl.origin !== previewOrigin) {
      storedPath = "";
      currentPath = pathname;
    } else if (iframe.src !== storedUrl.href)
      iframe.setAttribute("src", storedUrl.href);
  }

  updatePreviewLink(storedPath);
  if (storedPath) writeStoredPath(storedPath);

  // Listen to messages sent from the iframe which contains
  // the preview of the template. We inject the script
  // which sends these messages before the </body> tag of
  // all HTML pages rendered on preview subdomains.
  const receiveMessage = function receiveMessage(e) {
    if (e.origin !== previewOrigin) return;

    if (e.data && typeof e.data === "object") {
      return receivePreviewEvent(e);
    }

    if (typeof e.data !== "string" || e.data.indexOf("iframe:") !== 0) return;

    const path = normalizePath(e.data.slice("iframe:".length));

    // The visitor followed a link in the page on screen while a refresh was
    // loading the page they were on: that refresh would undo the navigation
    if (
      pendingFrame &&
      e.source === iframe.contentWindow &&
      path !== pendingPath.split("?")[0]
    ) {
      cancelSwap();
    }

    updatePreviewLink(path);
    writeStoredPath(path);
    currentPath = path || currentPath;
  };

  // Refreshing the preview: rather than reload the page in front of the
  // visitor, which shows it half styled until its stylesheets and fonts have
  // arrived, load the new one in a second iframe beside it and swap it in
  // once it has loaded. The old page stays on screen until then. Scroll
  // position lives on .iframe-scroll, not in the iframe, so it is kept.
  const SWAP_DEBOUNCE_MS = 100;
  // A page says it is ready when its fonts have loaded. One which does not
  // (the error page) is shown this long after it loads, and none is held
  // back longer than the timeout.
  const SWAP_LOAD_GRACE_MS = 1500;
  const SWAP_TIMEOUT_MS = 5000;
  let pendingFrame = null;
  // The page the pending frame is loading, with its query string
  let pendingPath = "";
  let debounceTimer = null;
  let timeoutTimer = null;

  const cancelSwap = function cancelSwap() {
    if (!pendingFrame) return;
    clearTimeout(timeoutTimer);
    pendingFrame.parentNode.removeChild(pendingFrame);
    pendingFrame = null;
  };

  const swapIn = function swapIn(next) {
    if (pendingFrame !== next) return;
    clearTimeout(timeoutTimer);
    pendingFrame = null;

    const previous = iframe;
    previous.removeAttribute("id");
    previous.parentNode.removeChild(previous);

    // The visitor may have switched between desktop and mobile while it
    // loaded, which only ever updated the frame on screen
    next.setAttribute("width", previous.getAttribute("width"));
    next.setAttribute("height", previous.getAttribute("height"));
    next.classList.toggle("mobile", previous.classList.contains("mobile"));

    next.id = "full_size_preview";
    next.style.visibility = "";
    iframe = next;

    // A refresh before the first page finished loading removes the frame
    // whose load dismisses the loading overlay
    previewIframeContainer.classList.add("loaded");
  };

  const startSwap = function startSwap() {
    cancelSwap();

    const next = iframe.cloneNode(false);
    next.removeAttribute("id");
    // Hidden, not display: none, so it still lays out and loads its fonts
    next.style.visibility = "hidden";
    pendingPath = currentPath;
    next.setAttribute("src", previewOrigin + pendingPath);
    next.addEventListener("load", function () {
      setTimeout(function () {
        swapIn(next);
      }, SWAP_LOAD_GRACE_MS);
    });

    pendingFrame = next;
    timeoutTimer = setTimeout(function () {
      swapIn(next);
    }, SWAP_TIMEOUT_MS);
    iframe.parentNode.appendChild(next);
  };

  // A save sends two triggers, the editor's own and the server's message
  // through the page, so bursts become one swap
  const scheduleSwap = function scheduleSwap() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(startSwap, SWAP_DEBOUNCE_MS);
  };

  function receivePreviewEvent(e) {
    const fromPending = pendingFrame && e.source === pendingFrame.contentWindow;

    if (e.data.type === "preview:ready") {
      if (fromPending) swapIn(pendingFrame);
      return;
    }

    if (e.data.type !== "preview:changed") return;

    // Tell the page we will refresh it, or it reloads itself
    e.source.postMessage({ type: "preview:ack" }, previewOrigin);

    // The page still loading is replaced by the swap its twin on screen starts
    if (fromPending || typeof e.data.path !== "string") return;

    currentPath = normalizePath(e.data.path) || currentPath;
    scheduleSwap();
  }

  document.addEventListener("template-preview:refresh", scheduleSwap);

  window.addEventListener("message", receiveMessage, false);

  // Desktop/Mobile toggle
  const DESKTOP = { width: 960, height: 1400, mode: "desktop" };
  const MOBILE = { width: 390, height: 844, mode: "mobile" };

  const setPreviewDimensions = function setPreviewDimensions(dim) {
    if (!iframe) return;
    iframe.setAttribute("width", String(dim.width));
    iframe.setAttribute("height", String(dim.height));
    document.documentElement.style.setProperty(
      "--preview-width",
      String(dim.width)
    );
  };

  const setView = function setView(mode) {
    const isMobile = mode === "mobile";
    setPreviewDimensions(isMobile ? MOBILE : DESKTOP);
    if (iframe) {
      if (isMobile) {
        iframe.classList.add("mobile");
      } else {
        iframe.classList.remove("mobile");
      }
    }
    if (previewIframeContainer) {
      if (isMobile) {
        previewIframeContainer.classList.add("is-mobile");
      } else {
        previewIframeContainer.classList.remove("is-mobile");
      }
      // Update --iframe-container-width after class change to reflect new container width
      updateIframeContainerWidth();
    }
    if (viewButtons) {
      for (let i = 0; i < viewButtons.length; i++) {
        const b = viewButtons[i];
        const active = b.getAttribute("data-view") === mode;
        b.classList.toggle("selected", active);
        b.setAttribute("aria-pressed", active ? "true" : "false");
      }
    }
  };

  if (viewButtons) {
    for (let i = 0; i < viewButtons.length; i++) {
      viewButtons[i].addEventListener("click", function (e) {
        let mode = this.getAttribute("data-view") || "desktop";
        if (!isValidViewMode(mode)) {
          mode = "desktop";
        }
        writeStoredViewMode(mode);
        setView(mode);
      });
    }
  }

  // Initialize view using stored mode (defaulting to desktop)
  // The server renders the state its cookie holds, which is what the page
  // already shows; localStorage wins where the cookie was missing or stale
  const storedViewMode = readStoredViewMode();
  if (storedViewMode) writeStoredViewMode(storedViewMode);
  setView(
    storedViewMode ||
      (previewIframeContainer.classList.contains("is-mobile")
        ? "mobile"
        : "desktop")
  );
}
