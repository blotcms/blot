// The homepage's templates carousel (index.html, css/home.css). Without
// this script the row scrolls sideways. With it, the track follows a drag
// one to one, stretches past either end, and on release springs to the card
// a flick would reach; the arrows page by the cards in view. The motion is
// the maintainer's (js/motion/, from template-patterns). Its own bundle,
// loaded only on the homepage (documentation/build/js.js).

const { drag } = require("./motion/drag.js");
const { createPager } = require("./motion/pager.js");
const { clamp } = require("./motion/motion.js");

const root = document.querySelector("[data-home-carousel]");

if (root) {
  const viewport = root.querySelector(".home-carousel-viewport");
  const track = root.querySelector(".home-carousel-track");
  const cards = [...track.children];
  const prev = root.querySelector("[data-home-carousel-prev]");
  const next = root.querySelector("[data-home-carousel-next]");

  let pitch = 1;
  let perView = 1;
  let pager = null;

  root.classList.add("is-carousel");

  // The card under the 24px margin, the cards wholly in view, and the
  // distance from one card to the next, measured
  const measure = () => {
    const gap = parseFloat(getComputedStyle(track).columnGap) || 0;
    pitch = cards[0].getBoundingClientRect().width + gap;
    perView = Math.max(1, Math.floor((viewport.clientWidth + gap + 1) / pitch));
  };

  const render = (position) => {
    track.style.transform = `translate3d(${-position * pitch}px, 0, 0)`;
    const at = pager && pager.running ? pager.target : position;
    const last = cards.length - perView;
    prev.disabled = at <= 0.01;
    next.disabled = at >= last - 0.01;
  };

  // A pager whose last stop leaves the last card at the right edge. It is
  // made again when the view's width changes, keeping the card in view
  const build = (index = 0) => {
    measure();
    if (pager) pager.stop();
    pager = createPager({
      count: Math.max(1, cards.length - perView + 1),
      pitch: () => pitch,
      maxFlick: perView,
      onPosition: render,
    });
    pager.set(clamp(index, 0, cards.length - perView));
  };

  build();

  drag(viewport, {
    axis: "x",
    onPress: () => {
      const caught = pager.running;
      pager.grab();
      return caught;
    },
    onStart: () => root.classList.add("is-dragging"),
    onMove: ({ dx }) => pager.move(dx),
    onEnd: ({ velocity }) => {
      root.classList.remove("is-dragging");
      pager.release(velocity.x);
    },
    onRelease: () => pager.settle(),
  });

  prev.addEventListener("click", () => pager.step(-perView));
  next.addEventListener("click", () => pager.step(perView));

  // A card reached with Tab comes into view. The browser may scroll the
  // clipped viewport to it first; the track does the moving instead
  track.addEventListener("focusin", (event) => {
    const index = cards.findIndex((card) => card.contains(event.target));
    if (index < 0) return;
    viewport.scrollLeft = 0;
    const first = Math.round(pager.target);
    if (index < first) pager.goTo(index);
    else if (index >= first + perView) pager.goTo(index - perView + 1);
  });
  viewport.addEventListener("scroll", () => {
    viewport.scrollLeft = 0;
  });

  let width = viewport.clientWidth;
  addEventListener("resize", () => {
    if (viewport.clientWidth === width) return;
    width = viewport.clientWidth;
    build(Math.round(pager.target));
  });
}
