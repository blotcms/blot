// The homepage's video thumbnail (documentation/home-video.js draws it). It
// loops a short story: the Trip to France post scrolls down and back up,
// the pointer opens the site's Photos page, drags Sunset.jpg from the
// desktop into the My site folder, and the page reloads with it first in
// the grid. The pointer opens it, comes back to the grid, drags it out
// again, the page reloads without it, and the pointer returns to the post.
// It plays only while the card is on screen; with reduced motion it stays
// a still frame. Clicking the card opens the video (js/watch.js,
// data-watch-trigger).
//
// The page first shows a picture of the opening frame, with the scene in a
// <template> (partials/video-thumbnail.html), so neither the scene nor
// pane's stylesheet holds up the first paint. Once the page has loaded,
// this fetches the stylesheet and the scene's pictures, puts the scene in
// place of the picture, and plays it. With reduced motion the picture stays.

const springValue = require("./spring.js");

const card = document.querySelector(".home-video");
const motion = window.matchMedia("(prefers-reduced-motion: reduce)");

const start = () => {
  const scene = card.querySelector(".home-video-scene");
  const pointer = card.querySelector("[data-home-video-pointer]");
  const files = [...card.querySelectorAll(".home-video-finder .pane-tree li")];
  const inFolder = files[3]; // Sunset.jpg, once dragged in
  const onDesktop = card.querySelectorAll(
    ".home-video-desktop .pane-tree li"
  )[1];
  const page = card.querySelector(".home-video-browser .pane-page");
  const path = card.querySelector(".home-video-browser .pane-u-p");
  const site = card.querySelector(".home-video-site");
  const nav = site.querySelectorAll("header span")[0]; // Photos
  const home = site.querySelector("header b"); // My site
  const newTile = card.querySelector("[data-home-video-new]");
  const back = card.querySelector(".home-video-back");
  const picture = onDesktop.querySelector("img");

  // A point in the scene's own 1280 x 720 coordinates, whatever its scale
  const scale = () => scene.getBoundingClientRect().width / scene.offsetWidth;
  const at = (el, fx, fy) => {
    const box = scene.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return {
      x: (r.left + r.width * fx - box.left) / scale(),
      y: (r.top + r.height * fy - box.top) / scale(),
    };
  };

  // The picture under the pointer while it's dragged, as big as its icon
  let ghost = null;
  let ghostSize = 0;
  const placeGhost = () => {
    if (!ghost) return;
    ghost.style.left = parseFloat(pointer.style.left) - ghostSize / 2 + "px";
    ghost.style.top = parseFloat(pointer.style.top) - ghostSize / 2 + "px";
  };

  // Where the pointer is, in the scene's coordinates
  const position = { x: 300, y: 640 };
  const place = (x, y) => {
    position.x = x;
    position.y = y;
    pointer.style.left = x + "px";
    pointer.style.top = y + "px";
    placeGhost();
  };

  const pageY = springValue(0, (v) => {
    site.style.transform = "translateY(" + -v + "px)";
  });

  // A hand doesn't move in straight lines: the pointer follows one smooth
  // curve, bowed a little off the line between where it is and where it's
  // going, easing in and out over the whole move. bend is how far the curve
  // bows, as a share of the distance (negative bows the other way)
  let timers = [];
  let frame = null;
  const later = (ms, run) => timers.push(setTimeout(run, ms));
  const ease = (t) =>
    t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  const glide = (to, seconds, bend = 0.12) => {
    const from = { x: position.x, y: position.y };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const control = {
      x: from.x + dx * 0.5 - dy * bend,
      y: from.y + dy * 0.5 + dx * bend,
    };
    const start = performance.now();
    cancelAnimationFrame(frame);
    const tick = (now) => {
      const t = ease(Math.min(1, (now - start) / (seconds * 1000)));
      const u = 1 - t;
      place(
        u * u * from.x + 2 * u * t * control.x + t * t * to.x,
        u * u * from.y + 2 * u * t * control.y + t * t * to.y
      );
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  };

  // A click or a grab: the pointer dips for a moment
  const press = () => {
    pointer.classList.add("is-pressed");
    later(160, () => pointer.classList.remove("is-pressed"));
  };

  // Picks up an icon: it stays dimmed in place, a copy follows the pointer
  const pickUp = (li) => {
    press();
    li.classList.add("pane-sel", "is-dragging");
    ghostSize =
      li.querySelector(".pane-icon").getBoundingClientRect().width / scale();
    ghost = document.createElement("div");
    ghost.className = "home-video-ghost";
    ghost.style.width = ghost.style.height = ghostSize + "px";
    ghost.style.backgroundImage = "url(" + picture.currentSrc + ")";
    scene.appendChild(ghost);
    placeGhost();
  };

  // Drops it: the icon it came from goes, the one it lands on shows
  const drop = (from, to) => {
    if (ghost) ghost.remove();
    ghost = null;
    from.classList.remove("pane-sel", "is-dragging");
    to.classList.add("pane-sel");
  };

  // Safari loads a page: it changes at once, as a fast site does
  const reload = (change) => later(60, change);

  const PATHS = { post: "/", index: "/photos", photo: "/photos/sunset" };
  const show = (view) => {
    site.dataset.view = view;
    path.textContent = PATHS[view];
  };

  const reset = () => {
    if (ghost) ghost.remove();
    ghost = null;
    pointer.classList.remove("is-pressed");
    for (const li of [...files, onDesktop])
      li.classList.remove("pane-sel", "is-dragging", "is-gone", "is-dropped");
    newTile.hidden = true;
    show("post");
  };

  // The pointer rests over the site, where each loop starts and ends
  const rest = at(page, 0.55, 0.45);
  place(rest.x, rest.y);

  // Each step's time, in ms from the start of the loop; the gaps between
  // them are the pauses
  const story = [
    [0, reset],
    // The post scrolls down, rests a moment, and back up
    [400, () => pageY.to(site.offsetHeight - page.offsetHeight, 1.6)],
    [2900, () => pageY.to(0, 1.5)],
    // The pointer clicks Photos in the site's menu
    [4500, () => glide(at(nav, 0.5, 0.6), 0.9, -0.1)],
    [5600, press],
    [5700, () => reload(() => show("index"))],
    // Sunset.jpg is dragged from the desktop into the folder
    [6700, () => glide(at(onDesktop, 0.5, 0.3), 1.2, 0.15)],
    [8200, () => pickUp(onDesktop)],
    [8500, () => glide(at(inFolder, 0.5, 0.3), 1.3, -0.08)],
    [
      10000,
      () => {
        drop(onDesktop, inFolder);
        onDesktop.classList.add("is-gone");
        inFolder.classList.add("is-dropped");
      },
    ],
    // The page reloads with it, first in the grid
    [10700, () => reload(() => (newTile.hidden = false))],
    // After a look, the pointer opens it
    [12000, () => glide(at(newTile, 0.5, 0.5), 1.1, 0.1)],
    [13400, press],
    [13500, () => reload(() => show("photo"))],
    // Takes it in, then goes back to the grid
    [15600, () => glide(at(back, 0.4, 0.5), 0.8, -0.12)],
    [16700, press],
    [16800, () => reload(() => show("index"))],
    // A pause, then it drags the picture back out of the folder
    [18000, () => glide(at(inFolder, 0.5, 0.3), 1.2, 0.1)],
    [19500, () => pickUp(inFolder)],
    [19800, () => glide(at(onDesktop, 0.5, 0.3), 1.3, 0.12)],
    [
      21300,
      () => {
        drop(inFolder, onDesktop);
        inFolder.classList.remove("is-dropped");
        onDesktop.classList.remove("is-gone");
      },
    ],
    // The page reloads without it
    [22000, () => reload(() => (newTile.hidden = true))],
    // And back to the post, by the site's title
    [23300, () => onDesktop.classList.remove("pane-sel")],
    [23300, () => glide(at(home, 0.4, 0.6), 1.0, -0.1)],
    [24500, press],
    [24600, () => reload(() => show("post"))],
    [25400, () => glide(rest, 1.0, 0.08)],
  ];
  const length = 27400;
  let running = false;

  const play = () => {
    timers.forEach(clearTimeout);
    timers = [];
    for (const [time, run] of story) later(time, run);
    later(length, () => running && play());
  };

  const set = (on) => {
    if (on === running) return;
    running = on;
    if (on) return play();
    timers.forEach(clearTimeout);
    timers = [];
    cancelAnimationFrame(frame);
    pageY.stop();
  };

  // Only play while the card can be seen and the tab is open
  let visible = true;
  const update = () => set(visible && !document.hidden);
  document.addEventListener("visibilitychange", update);
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    }).observe(card);
  } else update();
};

// Resolves once the stylesheet at href has loaded, whether this adds it or
// the page already links it; rejects if it can't be loaded
const stylesheet = (href) =>
  new Promise((resolve, reject) => {
    let link = [...document.querySelectorAll('link[rel="stylesheet"]')].find(
      (link) => link.href === href
    );
    if (link && link.sheet) return resolve();
    if (!link) {
      link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
    }
    link.addEventListener("load", resolve);
    link.addEventListener("error", reject);
  });

// Every picture the scene shows, as <img> or as a background, loaded and
// decoded, so it draws complete in place of the poster. One that fails is
// left out rather than holding the scene back
const pictures = (fragment) => {
  const urls = new Set();
  fragment.querySelectorAll("img").forEach((img) => urls.add(img.src));
  fragment.querySelectorAll("[style]").forEach((el) => {
    for (const [, url] of el.getAttribute("style").matchAll(/url\(([^)]+)\)/g))
      urls.add(url.replace(/^["']|["']$/g, ""));
  });
  return Promise.all(
    [...urls].map((url) => {
      const img = new Image();
      img.src = url;
      return img.decode().catch(() => {});
    })
  );
};

const loaded = new Promise((resolve) =>
  document.readyState === "complete"
    ? resolve()
    : window.addEventListener("load", resolve, { once: true })
);

// On phones the homepage's thumbnail fills the column (css/home.css), so
// the scene, laid out at 1280px, is scaled to it here: CSS can't divide
// the card's width by 1280px in the browsers the site supports
const phone = window.matchMedia("(max-width: 640px)");

const fit = () => {
  const scene = card.querySelector(".home-video-scene");
  scene.style.transform = "";
  scene.style.removeProperty("--pane-shadow-scale");
  if (!phone.matches || !card.closest(".home-hero")) return;
  const scale = card.clientWidth / 1.08 / 1280;
  scene.style.transform = "scale(" + scale + ")";
  scene.style.setProperty("--pane-shadow-scale", String(1 / scale));
};

if (card) {
  fit();
  window.addEventListener("resize", fit);
}

if (card && !motion.matches) {
  const scene = card.querySelector(".home-video-scene");
  const template = scene.querySelector("template");
  const poster = card.querySelector(".home-video-poster");

  if (!template) start();
  else
    loaded
      .then(() =>
        Promise.all([
          stylesheet(template.dataset.stylesheet),
          pictures(template.content),
        ])
      )
      .then(() => {
        scene.replaceChildren(template.content);
        if (poster) poster.remove();
        start();
      })
      // Without the stylesheet the scene would draw unstyled: the poster
      // stays, as with reduced motion
      .catch(() => {});
}
