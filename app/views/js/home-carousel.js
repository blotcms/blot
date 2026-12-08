// The homepage's templates carousel (index.html, css/home.css). Without
// this script the row scrolls sideways. With it, the cards follow a drag one
// to one and on release spring to the card a flick would reach (on phones,
// to where it would come to rest); the arrows
// move it one card at a time. It loops: after the last template comes the
// first. Each card is drawn at its distance from the position the short way
// round (pager.js's `wrap`), so a card only changes ends while it is out of
// view, and every template is in the page once. The motion is the
// maintainer's (js/motion/, from template-patterns). Its own bundle, loaded
// only on the homepage (documentation/build/js.js).

const { drag } = require("./motion/drag.js");
const { createPager } = require("./motion/pager.js");

const root = document.querySelector("[data-home-carousel]");

if (root) {
  const viewport = root.querySelector(".home-carousel-viewport");
  const track = root.querySelector(".home-carousel-track");
  const cards = [...track.children];
  const prev = root.querySelector("[data-home-carousel-prev]");
  const next = root.querySelector("[data-home-carousel-next]");

  const phone = window.matchMedia("(max-width: 640px)");

  let pitch = 1;
  let perView = 1;
  let pager = null;

  root.classList.add("is-carousel");

  // The cards wholly in view, and the distance from one card to the next,
  // measured
  const measure = () => {
    const gap = parseFloat(getComputedStyle(track).columnGap) || 0;
    pitch = cards[0].getBoundingClientRect().width + gap;
    perView = Math.max(1, Math.floor((viewport.clientWidth + gap + 1) / pitch));
  };

  // Card i sits i pitches along the track; move it to its distance from
  // the position instead
  const render = () => {
    cards.forEach((card, i) => {
      const x = (pager.offset(i) - i) * pitch;
      card.style.transform = `translate3d(${x}px, 0, 0)`;
    });
  };

  // Made again when the view's width changes, keeping the first card in
  // view
  const build = (index = 0) => {
    measure();
    if (pager) pager.stop();
    pager = createPager({
      count: cards.length,
      pitch: () => pitch,
      wrap: true,
      maxFlick: cards.length,
      // On phones a swipe lands where it comes to rest, between cards
      // as often as not; the arrows still move a whole card
      snap: () => !phone.matches,
      onPosition: render,
    });
    pager.set(index);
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

  prev.addEventListener("click", () => pager.step(-1));
  next.addEventListener("click", () => pager.step(1));

  // A card reached with Tab comes into view. The browser may scroll the
  // clipped viewport to it first; the cards do the moving instead
  track.addEventListener("focusin", (event) => {
    const index = cards.findIndex((card) => card.contains(event.target));
    if (index < 0) return;
    viewport.scrollLeft = 0;
    const offset = pager.offset(index);
    if (offset < -0.01) pager.goTo(index);
    else if (offset > perView - 1.01) pager.goTo(index - perView + 1);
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
