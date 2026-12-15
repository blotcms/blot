// Copied from the maintainer's template-patterns project
// (template-patterns/assets/motion/pager.js), as CommonJS for the
// documentation bundle. The comments are the original's.

const {
  band,
  clamp,
  createValue,
  presets,
  project,
  unband,
} = require("./motion.js");

// A paging position: an item index, fractional while moving. It follows a drag, stretches past
// either end (or loops, with `wrap`), and on release springs to the item a flick would reach, at
// most `maxFlick` items from where the drag began. Retargeting keeps the current speed. The pager
// owns no elements; draw it from `onPosition` (use `offset(i)` to place item i), and feed it a
// drag (see drag.js):
//
// const pager = createPager({ count, pitch: () => width + gap, onPosition: render });
// drag(element, {
//   axis: "x",
//   onPress: () => pager.grab(),
//   onMove: ({ dx }) => pager.move(dx),
//   onEnd: ({ velocity }) => pager.release(velocity.x),
//   onRelease: () => pager.settle(),
// });
//
// createPager({
//   count,                   // number of items
//   pitch() => px,           // distance between items
//   wrap: false,             // loop: after the last item comes the first, one item away
//   stretch() => items,      // how far the ends stretch: band()'s dimension, in items (default 1)
//   spring: presets.page,
//   maxFlick: 1,             // items a release may move from where the drag began
//   onPosition(position),    // every change; with `wrap` the position runs past 0 and count
// })
//
// Reading: position (raw), index (the item nearest the position), target (the item it is heading
//   to, or resting on), running, offset(i) (items from the position to item i; the short way
//   round with `wrap`).
// Moving: goTo(i, { velocity }), step(±n) (from the target, so quick steps add up), push(velocity)
//   (a kick toward the target, e.g. a bounce at an end), set(position), sync(position), stop().
// Dragging: grab(), move(dx), release(vx) → target, settle().
function createPager({
  count,
  pitch,
  wrap = false,
  stretch = () => 1,
  spring = presets.page,
  maxFlick = 1,
  // Whether a release lands on an item (true) or wherever the flick would
  // carry it, slowing down naturally (false). Read at each release.
  snap = () => true,
  onPosition = () => {},
}) {
  const last = count - 1;
  const mod = (value) => ((value % count) + count) % count;
  // The shortest signed distance in items from `from` to item `index`.
  const toward = (from, index) =>
    wrap ? mod(index - from + count / 2) - count / 2 : index - from;
  const value = createValue({ onUpdate: (position) => onPosition(position) });
  // The raw (unwrapped) position the pager is heading to or resting on.
  let goal = 0;
  let start = 0;
  let origin = 0;

  function aim(raw, velocity) {
    goal = wrap ? raw : clamp(raw, 0, last);
    if (velocity !== undefined) value.velocity = velocity;
    value.precision = 0.25 / pitch();
    value.to(goal, spring);
  }

  const pager = {
    get position() {
      return value.value;
    },
    get index() {
      const nearest = Math.round(value.value);
      return wrap ? mod(nearest) : clamp(nearest, 0, last);
    },
    get target() {
      return wrap ? mod(goal) : goal;
    },
    get running() {
      return value.running;
    },
    offset(index) {
      return toward(value.value, index);
    },
    // Spring to item `index` (the short way round with `wrap`), keeping the current speed
    // unless a velocity in items per second is given.
    goTo(index, { velocity } = {}) {
      aim(goal + toward(goal, wrap ? index : clamp(index, 0, last)), velocity);
    },
    // Move `delta` items on from the target, so quick presses add up.
    step(delta) {
      aim(Math.round(goal) + delta);
    },
    // Kick the pager at `velocity` items per second; it springs back to its target.
    push(velocity) {
      aim(goal, velocity);
    },
    // Jump to a position at rest.
    set(position) {
      goal = Math.round(position);
      value.set(position);
    },
    // Record a position set elsewhere (say by a filmstrip) without drawing it.
    sync(position) {
      value.stop();
      value.value = position;
      value.velocity = 0;
      goal = Math.round(position);
    },
    stop() {
      value.stop();
    },
    // A press: stop where it is, picking up a stretched position as the raw one it came from.
    grab() {
      value.stop();
      start = wrap ? value.value : unband(value.value, 0, last, stretch());
      origin = Math.round(start);
    },
    // Follow a drag `dx` pixels from the press.
    move(dx) {
      value.velocity = 0;
      const raw = start - dx / pitch();
      value.set(wrap ? raw : band(raw, 0, last, stretch()));
    },
    // Let go at `vx` px/s: spring to where the flick would come to rest. Returns the target item.
    release(vx) {
      const velocity = -vx / pitch();
      const projected = value.value + project(velocity);
      const landing = snap() ? Math.round(projected) : projected;
      aim(clamp(landing, origin - maxFlick, origin + maxFlick), velocity);
      return pager.target;
    },
    // A press that didn't become a drag: carry on to the nearest item.
    settle() {
      aim(snap() ? Math.round(value.value) : value.value);
    },
  };
  return pager;
}

module.exports = { createPager };
