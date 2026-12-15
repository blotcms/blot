// The video (partials/video.html): a black screen over the homepage, or
// the standalone /watch page, with our own player around Bunny Stream's
// HLS stream. Pointing at a thumbnail (hover, focus or touch) loads the
// stream and buffers its opening seconds, so a click usually starts it at
// once, with sound.

(function () {
  const screen = document.querySelector("[data-watch-screen]");
  if (!screen) return;

  const player = screen.querySelector("[data-video-player]");
  const video = player && player.querySelector("video");
  // Every link that opens the video (the homepage's thumbnail and the words
  // under it, the documentation's line and thumbnail); focus goes back to
  // the one that was used
  const triggers = [...document.querySelectorAll("[data-watch-trigger]")];
  let trigger = triggers[0];
  const close = screen.querySelector("[data-watch-close]");
  const standalone = document.body.classList.contains("watch-page");

  let active = standalone;

  // hls.js plays it wherever Media Source Extensions exist (Safari and iOS
  // 17.1 and later included), so the video starts at the rendition we
  // choose. A browser's own HLS player starts with the playlist's first
  // rendition, 240p, so it is only the fallback for older iPhones
  const mediaSource = !!(window.MediaSource || window.ManagedMediaSource);
  const nativeHLS =
    !mediaSource &&
    !!video &&
    video.canPlayType("application/vnd.apple.mpegurl") !== "";

  // While only pointed at, hls.js buffers no more than this many seconds;
  // once the video plays it buffers as it normally would
  const WARM_BUFFER = 8;
  const PLAYING_BUFFER = 30;
  // hls.js would otherwise fill 60 MB, the whole video at a low rendition,
  // which is wasted on someone who stops watching
  const MAX_BUFFER = 60;

  let hls;
  let ready; // resolves once the video has a source
  let hlsScript;

  function loadHlsScript() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsScript) return hlsScript;

    hlsScript = new Promise(function (resolve, reject) {
      const script = document.createElement("script");
      script.src = player.dataset.hls;
      script.async = true;
      script.onload = function () {
        resolve(window.Hls);
      };
      script.onerror = function () {
        hlsScript = null;
        reject(new Error("hls.js did not load"));
      };
      document.head.appendChild(script);
    });

    return hlsScript;
  }

  // The first guess at the connection's speed, which picks the first
  // rendition before hls.js has measured anything
  function bandwidthEstimate() {
    const connection = navigator.connection;
    if (connection && connection.downlink > 0)
      return connection.downlink * 1e6 * 0.8;
    return 1e6;
  }

  // The rendition to start with, before hls.js has measured the
  // connection: the smallest that fills the player's pixels on this screen
  // (its size times the pixel ratio), or the largest there is when none
  // does. hls.js steps down from there if the video can't keep up. A
  // connection the browser knows is slow (Save-Data, or 2G and 3G) starts
  // at the lowest and lets hls.js climb
  function startLevel(levels) {
    const connection = navigator.connection;
    if (
      connection &&
      (connection.saveData || /2g|3g/.test(connection.effectiveType || ""))
    )
      return lowestLevel(levels);
    return fillLevel(levels);
  }

  function lowestLevel(levels) {
    let lowest = 0;
    levels.forEach(function (level, index) {
      if (level.height < levels[lowest].height) lowest = index;
    });
    return lowest;
  }

  function fillLevel(levels) {
    const ratio = window.devicePixelRatio || 1;
    const width = (player.clientWidth || window.innerWidth) * ratio;
    const height = (player.clientHeight || window.innerHeight) * ratio;

    const order = levels
      .map(function (level, index) {
        return { index: index, width: level.width, height: level.height };
      })
      .sort(function (a, b) {
        return a.height - b.height;
      });

    // The same test hls.js uses to cap renditions to the player's size
    const fills = order.find(function (level) {
      return level.width >= width || level.height >= height;
    });
    return (fills || order[order.length - 1]).index;
  }

  // Gives the video its source and starts loading it. Called when a
  // thumbnail is pointed at and again when the video opens
  function prepare() {
    if (!video) return Promise.resolve();
    if (ready) return ready;

    video.poster = player.dataset.poster;

    if (nativeHLS) {
      video.preload = "auto";
      video.src = player.dataset.src;
      ready = Promise.resolve();
      return ready;
    }

    ready = loadHlsScript()
      .then(function (Hls) {
        if (!Hls || !Hls.isSupported()) {
          video.src = player.dataset.src;
          return;
        }

        hls = new Hls({
          // Never more pixels than the player shows, counting the screen's
          // pixel density: a phone gets 720p or less, a large retina
          // window 1440p
          capLevelToPlayerSize: true,
          abrEwmaDefaultEstimate: bandwidthEstimate(),
          maxBufferLength: active ? PLAYING_BUFFER : WARM_BUFFER,
          maxMaxBufferLength: active ? MAX_BUFFER : WARM_BUFFER,
          // Loading waits until the start rendition is chosen
          autoStartLoad: false,
        });

        hls.on(Hls.Events.MANIFEST_PARSED, function (event, data) {
          const level = startLevel(data.levels);
          // hls.js only measures the player a moment after loading starts,
          // and until then would climb past what the player can show
          hls.autoLevelCapping = fillLevel(data.levels);
          hls.startLevel = level;
          hls.startLoad();
        });

        hls.on(Hls.Events.ERROR, function (event, data) {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            unload();
          }
        });

        hls.loadSource(player.dataset.src);
        hls.attachMedia(video);
      })
      .catch(function () {
        ready = null;
      });

    return ready;
  }

  function bufferFully() {
    if (!hls) return;
    hls.config.maxBufferLength = PLAYING_BUFFER;
    hls.config.maxMaxBufferLength = MAX_BUFFER;
  }

  // Empties the player, so a closed video stops downloading
  function unload() {
    if (!video) return;
    if (hls) hls.destroy();
    hls = null;
    ready = null;
    video.removeAttribute("src");
    video.load();
    setPaused(true);
  }

  function play() {
    if (!video || !active) return;
    bufferFully();

    const result = video.play();
    if (!result) return;

    // Without a click (the standalone page, opened by its address) the
    // browser only lets it start muted
    result.catch(function (error) {
      if (error.name !== "NotAllowedError" || video.muted || !active) return;
      video.muted = true;
      video.play().catch(function () {});
    });
  }

  function start() {
    // The source is already there (the thumbnail was pointed at, or the
    // browser plays HLS itself): play inside the click, so it has sound
    if (hls || (ready && nativeHLS)) {
      play();
      return;
    }
    // Not loaded yet (a click with no hover first, as on a phone): a play()
    // inside the click lets Safari play this element with sound later,
    // once hls.js has attached; the call itself fails, which is expected
    if (video && !ready) video.play().catch(function () {});
    prepare().then(play);
  }

  function togglePlay() {
    if (!video) return;
    if (video.paused || video.ended) start();
    else video.pause();
  }

  // Controls

  const playButton = player && player.querySelector("[data-video-play]");
  const muteButton = player && player.querySelector("[data-video-mute]");
  const fullscreenButton =
    player && player.querySelector("[data-video-fullscreen]");
  const seek = player && player.querySelector("[data-video-seek]");
  const time = player && player.querySelector("[data-video-time]");
  const durationLabel = player && player.querySelector("[data-video-duration]");
  let seeking = false;
  let idleTimer;

  function formatTime(seconds) {
    seconds = Math.max(0, Math.floor(seconds || 0));
    const minutes = Math.floor(seconds / 60);
    const rest = String(seconds % 60).padStart(2, "0");
    return minutes + ":" + rest;
  }

  function setPaused(paused) {
    player.classList.toggle("is-paused", paused);
    playButton.setAttribute("aria-label", paused ? "Play" : "Pause");
    if (paused) showControls();
    else hideControlsSoon();
  }

  function updateTime() {
    const duration = video.duration || 0;
    const current = seeking ? Number(seek.value) : video.currentTime;
    if (!seeking) seek.value = current;
    seek.max = duration;
    seek.setAttribute(
      "aria-valuetext",
      formatTime(current) + " of " + formatTime(duration)
    );
    seek.style.setProperty(
      "--progress",
      duration ? (current / duration) * 100 + "%" : "0%"
    );
    time.textContent = formatTime(current);
    durationLabel.textContent = formatTime(duration);
  }

  function updateBuffered() {
    const duration = video.duration || 0;
    const buffered = video.buffered;
    let end = 0;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= video.currentTime + 1)
        end = Math.max(end, buffered.end(i));
    }
    seek.style.setProperty(
      "--buffered",
      duration ? (end / duration) * 100 + "%" : "0%"
    );
  }

  function updateMuted() {
    player.classList.toggle("is-muted", video.muted);
    muteButton.setAttribute("aria-label", video.muted ? "Unmute" : "Mute");
  }

  // The controls fade out while the video plays and the pointer is still,
  // and come back when it moves or a control has focus
  function showControls() {
    clearTimeout(idleTimer);
    player.classList.remove("is-idle");
  }

  function hideControlsSoon() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (video.paused || player.contains(document.activeElement)) return;
      player.classList.add("is-idle");
    }, 2500);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (player.requestFullscreen) {
      player.requestFullscreen().catch(function () {});
    } else if (player.webkitRequestFullscreen) {
      player.webkitRequestFullscreen();
    } else if (video.webkitEnterFullscreen) {
      // iPhones only put the video itself into full screen, with the
      // system's own controls
      video.webkitEnterFullscreen();
    }
  }

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  if (video) {
    video.addEventListener("play", function () {
      setPaused(false);
    });
    video.addEventListener("pause", function () {
      setPaused(true);
    });
    video.addEventListener("ended", function () {
      setPaused(true);
    });
    video.addEventListener("timeupdate", updateTime);
    video.addEventListener("durationchange", updateTime);
    video.addEventListener("progress", updateBuffered);
    video.addEventListener("volumechange", updateMuted);
    video.addEventListener("waiting", function () {
      player.classList.add("is-waiting");
    });
    ["playing", "canplay", "pause", "emptied"].forEach(function (type) {
      video.addEventListener(type, function () {
        player.classList.remove("is-waiting");
      });
    });

    video.addEventListener("click", togglePlay);
    video.addEventListener("dblclick", toggleFullscreen);
    playButton.addEventListener("click", togglePlay);
    muteButton.addEventListener("click", function () {
      video.muted = !video.muted;
    });
    fullscreenButton.addEventListener("click", toggleFullscreen);

    seek.addEventListener("input", function () {
      seeking = true;
      updateTime();
    });
    seek.addEventListener("change", function () {
      seeking = false;
      video.currentTime = Number(seek.value);
      updateTime();
    });

    // Anywhere on the screen, since the controls sit below the picture
    screen.addEventListener("pointermove", function () {
      showControls();
      if (!video.paused) hideControlsSoon();
    });
    player.addEventListener("focusin", showControls);
    player.addEventListener("focusout", function () {
      if (!video.paused) hideControlsSoon();
    });

    updateMuted();
  }

  // Keys while the video is open, as on most video sites. Buttons and the
  // seek bar keep their own keys
  document.addEventListener("keydown", function (event) {
    if (!active || !video || event.metaKey || event.ctrlKey || event.altKey)
      return;
    const target = event.target;
    if (target.closest && target.closest("button, input, a")) return;

    if (event.key === " " || event.key === "k") {
      togglePlay();
    } else if (event.key === "ArrowLeft") {
      video.currentTime = Math.max(0, video.currentTime - 5);
    } else if (event.key === "ArrowRight") {
      video.currentTime = Math.min(video.duration || 0, video.currentTime + 5);
    } else if (event.key === "m") {
      video.muted = !video.muted;
    } else if (event.key === "f") {
      toggleFullscreen();
    } else {
      return;
    }
    event.preventDefault();
    showControls();
    if (!video.paused) hideControlsSoon();
  });

  // The screen

  function setScreenState(isActive) {
    if (!isActive && video) video.pause();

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
    start();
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
    hideWatch();
  }

  function hideWatch() {
    if (isFullscreen()) toggleFullscreen();
    setScreenState(false);
    if (!standalone) unload();
    // Focus goes back to the thumbnail without loading the video again
    returningFocus = true;
    if (trigger) trigger.focus();
    returningFocus = false;
  }

  // Pointing at a thumbnail starts loading the video
  let returningFocus = false;
  function warm() {
    if (returningFocus) return;
    prepare();
  }

  triggers.forEach(function (link) {
    link.addEventListener("pointerenter", warm);
    link.addEventListener("focus", warm);
    link.addEventListener("touchstart", warm, { passive: true });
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

  // Escape closes it, as the close button does, unless it only leaves
  // full screen
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && active && !standalone && !isFullscreen())
      closeWatch(event);
  });

  window.addEventListener("popstate", function () {
    if (window.location.pathname === "/watch") {
      openWatch(false);
    } else if (!standalone) {
      hideWatch();
    }
  });

  if (standalone) openWatch(false);
})();
