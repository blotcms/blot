// The homepage's video thumbnail (documentation/home-video.js draws it). It
// loops a short story: the Trip to France post scrolls down and back up,
// Safari opens the site's Photos page, the pointer drags Sunset.jpg from the
// desktop into the My site folder and the page reloads with it, then drags
// it back out and the page reloads without it, and Safari returns to the
// post. It plays only while the card is on screen; with reduced motion it
// stays a still frame. Clicking the card opens the video (js/watch.js,
// data-watch-trigger).

const springValue = require("./spring.js");

const card = document.querySelector(".home-video");
const motion = window.matchMedia("(prefers-reduced-motion: reduce)");

if (card && !motion.matches) {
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
  const newTile = card.querySelector("[data-home-video-new]");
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

  const px = springValue(300, (v) => {
    pointer.style.left = v + "px";
    placeGhost();
  });
  const py = springValue(640, (v) => {
    pointer.style.top = v + "px";
    placeGhost();
  });
  const pageY = springValue(0, (v) => {
    site.style.transform = "translateY(" + -v + "px)";
  });

  const go = (point, seconds) => {
    px.to(point.x, seconds);
    py.to(point.y, seconds);
  };

  // Picks up an icon: it stays dimmed in place, a copy follows the pointer
  const pickUp = (li) => {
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

  // Safari reloads: the page dims, changes, and comes back
  const reload = (change) => {
    page.classList.add("is-reloading");
    setTimeout(change, 200);
    setTimeout(() => page.classList.remove("is-reloading"), 400);
  };

  const show = (view) => {
    site.dataset.view = view;
    path.textContent = view === "index" ? "/photos" : "/";
  };

  const reset = () => {
    if (ghost) ghost.remove();
    ghost = null;
    for (const li of [...files, onDesktop])
      li.classList.remove("pane-sel", "is-dragging", "is-gone", "is-dropped");
    newTile.hidden = true;
    show("post");
  };

  // The pointer rests over the site, where each loop starts and ends
  const rest = at(page, 0.55, 0.45);
  px.set(rest.x);
  py.set(rest.y);

  const story = [
    [0, reset],
    // The post scrolls down and back up
    [200, () => pageY.to(site.offsetHeight - page.offsetHeight, 1.4)],
    [2200, () => pageY.to(0, 1.4)],
    // Safari opens the Photos page
    [3800, () => reload(() => show("index"))],
    // Sunset.jpg is dragged from the desktop into the folder
    [4400, () => go(at(onDesktop, 0.5, 0.3), 0.9)],
    [5500, () => pickUp(onDesktop)],
    [5700, () => go(at(inFolder, 0.5, 0.3), 1.1)],
    [
      7000,
      () => {
        drop(onDesktop, inFolder);
        onDesktop.classList.add("is-gone");
        inFolder.classList.add("is-dropped");
      },
    ],
    // The page reloads with it
    [7600, () => reload(() => (newTile.hidden = false))],
    // And back out onto the desktop
    [8800, () => pickUp(inFolder)],
    [9000, () => go(at(onDesktop, 0.5, 0.3), 1.1)],
    [
      10300,
      () => {
        drop(inFolder, onDesktop);
        inFolder.classList.remove("is-dropped");
        onDesktop.classList.remove("is-gone");
      },
    ],
    // The page reloads without it
    [10900, () => reload(() => (newTile.hidden = true))],
    // Back to the post
    [
      12000,
      () => {
        onDesktop.classList.remove("pane-sel");
        go(rest, 0.9);
      },
    ],
    [12400, () => reload(() => show("post"))],
  ];
  const length = 13800;
  let timers = [];
  let running = false;

  const play = () => {
    timers.forEach(clearTimeout);
    timers = story.map(([time, run]) => setTimeout(run, time));
    timers.push(setTimeout(() => running && play(), length));
  };

  const set = (on) => {
    if (on === running) return;
    running = on;
    if (on) return play();
    timers.forEach(clearTimeout);
    [px, py, pageY].forEach((value) => value.stop());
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
}
