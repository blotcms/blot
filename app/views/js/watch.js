const WATCH_PLAYER_SCRIPT =
  "https://assets.mediadelivery.net/playerjs/player-0.1.0.min.js";

(function () {
  const screen = document.querySelector("[data-watch-screen]");
  if (!screen) return;

  const frame = screen.querySelector("iframe");
  // Every link that opens the video (the homepage's thumbnail and the words
  // under it, the documentation's line and thumbnail); focus goes back to
  // the one that was used
  const triggers = [...document.querySelectorAll("[data-watch-trigger]")];
  let trigger = triggers[0];
  const close = screen.querySelector("[data-watch-close]");
  const standalone = document.body.classList.contains("watch-page");

  let active = standalone;
  let player;
  let playerPromise;
  let playerScriptPromise;

  function loadPlayerScript() {
    if (window.playerjs) return Promise.resolve(window.playerjs);
    if (playerScriptPromise) return playerScriptPromise;

    playerScriptPromise = new Promise(function (resolve, reject) {
      const script = document.createElement("script");
      script.src = WATCH_PLAYER_SCRIPT;
      script.async = true;
      script.onload = function () {
        resolve(window.playerjs);
      };
      script.onerror = reject;
      document.head.appendChild(script);
    });

    return playerScriptPromise;
  }

  function createPlayer() {
    if (player) return Promise.resolve(player);
    if (playerPromise) return playerPromise;
    if (!frame) return Promise.resolve();

    // The video is fetched only now: the iframe holds its address in
    // data-src until someone opens it
    if (!frame.getAttribute("src")) frame.src = frame.dataset.src;

    playerPromise = loadPlayerScript()
      .then(function (playerjs) {
        if (!playerjs || !playerjs.Player) return;

        player = new playerjs.Player(frame);
        player.on("ready", function () {
          if (active) playVideo();
        });

        return player;
      })
      .catch(function () {
        // The iframe remains usable if the Player.js helper cannot load.
      });

    return playerPromise;
  }

  function playVideo() {
    if (!player || !active) return;

    try {
      const result = player.play();
      if (result && typeof result.catch === "function")
        result.catch(function () {});
    } catch (error) {}
  }

  function setScreenState(isActive) {
    if (!isActive && player) {
      try {
        const result = player.pause();
        if (result && typeof result.catch === "function")
          result.catch(function () {});
      } catch (error) {}
    }

    active = isActive;
    document.body.classList.toggle("is-watching", isActive);
    screen.classList.toggle("is-active", isActive);
    screen.setAttribute("aria-hidden", isActive ? "false" : "true");
    // Closed, its close button and the player are out of the tab order
    if (!standalone) screen.inert = !isActive;
    setPageInert(isActive);
  }

  // While the video is open, the page behind it can't be reached with Tab
  // or a screen reader: every sibling of the screen and of each of its
  // ancestors is inert, the header too (its logo stays visible, in white)
  function setPageInert(isInert) {
    if (standalone) return;
    for (let node = screen; node && node !== document.body;) {
      const parent = node.parentElement;
      if (!parent) break;
      for (const sibling of parent.children) {
        if (sibling === node || sibling.matches("script, style")) continue;
        sibling.inert = isInert;
      }
      node = parent;
    }
  }

  function openWatch(updateUrl) {
    if (updateUrl && window.location.pathname !== "/watch") {
      window.history.pushState({ watch: true }, "", "/watch");
    }

    setScreenState(true);
    createPlayer().then(playVideo);
    if (close) close.focus();
  }

  function closeWatch(event) {
    if (event) event.preventDefault();

    if (standalone) {
      window.location.href = "/";
      return;
    }

    if (window.history.state && window.history.state.watch) {
      window.history.back();
      return;
    }

    window.history.replaceState({}, "", "/");
    setScreenState(false);
    unloadVideo();
    if (trigger) trigger.focus();
  }

  // Closed, the iframe is emptied again, so the video stops downloading
  function unloadVideo() {
    if (standalone || !frame) return;
    player = null;
    playerPromise = null;
    frame.removeAttribute("src");
  }

  triggers.forEach(function (link) {
    link.addEventListener("click", function (event) {
      event.preventDefault();
      // The words under the homepage's thumbnail are out of the tab order,
      // so focus returns to a link that can hold it
      trigger =
        link.tabIndex < 0
          ? triggers.find((t) => t.tabIndex >= 0) || link
          : link;
      openWatch(true);
    });
  });

  if (close) close.addEventListener("click", closeWatch);

  // A click on the black around the video closes it too
  screen.addEventListener("click", function (event) {
    if (event.target === screen && active && !standalone) closeWatch(event);
  });

  // Escape closes it, as the close button does
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && active && !standalone) closeWatch(event);
  });

  window.addEventListener("popstate", function () {
    if (window.location.pathname === "/watch") {
      openWatch(false);
    } else if (!standalone) {
      setScreenState(false);
      unloadVideo();
      if (trigger) trigger.focus();
    }
  });

  if (standalone) openWatch(false);
})();
