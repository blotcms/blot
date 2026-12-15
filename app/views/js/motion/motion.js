// Copied from the maintainer's template-patterns project
// (template-patterns/assets/motion/motion.js), as CommonJS for the
// documentation bundle, with only what the homepage's template carousel
// (js/home-carousel.js) uses. The comments are the original's; Array#at
// is spelled out for older browsers.

// Motion primitives measured from iOS 26 Photos (see /resources/animation/). No DOM beyond fade().

const presets = {
  page: { omega: 13.27, zeta: 1 },
};

// Per-millisecond deceleration rates: UIScrollView's normal and fast. Not measured.
const DECELERATION = 0.998;
// UIScrollView's rubber-band constant. Not measured.
const RUBBER_BAND = 0.55;

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// A damped spring (mass 1, stiffness ω², damping 2ζω) from (x0, v0) toward target after t seconds.
// Returns [position, velocity].
function spring(x0, v0, target, { omega, zeta }, t) {
  const a = x0 - target;
  const decay = Math.exp(-zeta * omega * t);
  if (zeta === 1) {
    const b = v0 + omega * a;
    return [target + (a + b * t) * decay, (v0 - omega * b * t) * decay];
  }
  if (zeta > 1) {
    const r = omega * Math.sqrt(zeta * zeta - 1);
    const r1 = -zeta * omega + r;
    const r2 = -zeta * omega - r;
    const c2 = (v0 - r1 * a) / (r2 - r1);
    const c1 = a - c2;
    const e1 = Math.exp(r1 * t);
    const e2 = Math.exp(r2 * t);
    return [target + c1 * e1 + c2 * e2, c1 * r1 * e1 + c2 * r2 * e2];
  }
  const wd = omega * Math.sqrt(1 - zeta * zeta);
  const b = (v0 + zeta * omega * a) / wd;
  const cos = Math.cos(wd * t);
  const sin = Math.sin(wd * t);
  return [
    target + decay * (a * cos + b * sin),
    decay *
      ((b * wd - zeta * omega * a) * cos - (a * wd + zeta * omega * b) * sin),
  ];
}

// Run a spring on requestAnimationFrame until it is within `precision` of the target.
// `now` lets a page run animations on its own clock. Returns a stop function.
function runSpring({
  from,
  velocity = 0,
  to,
  params,
  precision = 0.01,
  now = () => performance.now(),
  onUpdate,
  onDone,
}) {
  const start = now();
  let id;
  const tick = () => {
    let [x, v] = spring(
      from,
      velocity,
      to,
      params,
      Math.max(0, now() - start) / 1000
    );
    const settled =
      Math.abs(x - to) < precision && Math.abs(v) < precision * 20;
    if (settled) [x, v] = [to, 0];
    onUpdate(x, v);
    if (settled) onDone?.();
    else id = requestAnimationFrame(tick);
  };
  id = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(id);
}

// A value that animates on springs. Starting a new animation keeps the current velocity, so
// retargeting mid-flight never jolts. With reduced motion, animations jump to their target.
function createValue({
  value = 0,
  precision = 0.01,
  now,
  onUpdate = () => {},
} = {}) {
  let stop = null;
  const state = {
    value,
    velocity: 0,
    precision,
    get running() {
      return Boolean(stop);
    },
    stop() {
      stop?.();
      stop = null;
    },
    set(next, velocity = 0) {
      state.stop();
      state.value = next;
      state.velocity = velocity;
      onUpdate(next, velocity);
    },
    // Spring to `target`.
    to(target, params, done) {
      state.stop();
      if (reduceMotion.matches) {
        state.set(target);
        done?.();
        return;
      }
      stop = runSpring({
        from: state.value,
        velocity: state.velocity,
        to: target,
        params,
        precision: state.precision,
        now,
        onUpdate(x, v) {
          state.value = x;
          state.velocity = v;
          onUpdate(x, v);
        },
        onDone() {
          stop = null;
          done?.();
        },
      });
    },
  };
  return state;
}

// How far a flick at `velocity` (units per second) travels while decelerating at `rate` per ms.
const project = (velocity, rate = DECELERATION) =>
  (velocity / 1000) * (rate / (1 - rate));

// Stretch for a pull of `over` past an edge, in a space of size `dimension`: less the further it goes.
const rubberBand = (over, dimension, c = RUBBER_BAND) =>
  (over * dimension * c) / (dimension + c * over);

// The raw position that band() draws at `value`, so a drag can pick up a stretched value.
function unband(value, min, max, dimension, c = RUBBER_BAND) {
  const raw = (r) =>
    (r * dimension) / (c * (dimension - Math.min(r, 0.99 * dimension)));
  if (value < min) return min - raw(min - value);
  if (value > max) return max + raw(value - max);
  return value;
}

// Clamp `value` to [min, max] with rubber-banded overshoot.
function band(value, min, max, dimension, c = RUBBER_BAND) {
  if (value < min) return min - rubberBand(min - value, dimension, c);
  if (value > max) return max + rubberBand(value - max, dimension, c);
  return value;
}

// Release velocity from pointer samples: only the last `window` ms count, so holding still
// before letting go means no flick. Velocities are in pixels per second.
function velocityTracker(window = 100) {
  let samples = [];
  return {
    reset() {
      samples = [];
    },
    add(event) {
      samples.push({ t: event.timeStamp, x: event.clientX, y: event.clientY });
      samples = samples.filter((sample) => event.timeStamp - sample.t < window);
    },
    velocity(timeStamp = samples[samples.length - 1]?.t ?? 0) {
      const recent = samples.filter((sample) => timeStamp - sample.t < window);
      const first = recent[0];
      const last = recent[recent.length - 1];
      if (!first || first === last) return { x: 0, y: 0 };
      const elapsed = Math.max(1, last.t - first.t) / 1000;
      return {
        x: (last.x - first.x) / elapsed,
        y: (last.y - first.y) / elapsed,
      };
    },
  };
}

module.exports = {
  presets,
  reduceMotion,
  clamp,
  createValue,
  project,
  unband,
  band,
  velocityTracker,
};
