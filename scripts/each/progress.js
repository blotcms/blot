"use strict";

// Nested progress indicator for the scripts/each/* iterators.
//
// Each iterator pushes a frame before its loop and pops it in the loop's
// final callback, ticking once per item:
//
//   var bar = progress.push("Blog", blogIDs.length);
//   ... bar.tick() per blog ...
//   bar.pop();
//
// Because template.js -> blog.js and view.js -> template.js, the frames
// nest on their own and the status line reads
//
//   42%  Blog blog_1234567 (23/55)  Template (1/4)  View (7/12)
//
// A frame may opt into the leading percentage and may set contextual display
// data (the item currently in flight and its one-based index) independently of
// its completed-item index. Percentages are rounded to the nearest whole
// number with Math.round; an empty total is displayed as 0%.
//
// On a TTY the line is pinned to the bottom and redrawn after anything the
// script logs, so it survives stdout scrolling past. When stdout is not a
// TTY (CI, a pipe, a log file) it falls back to a throttled plain line so
// the output stays greppable. Set PROGRESS=0 / NO_PROGRESS=1 to silence it;
// it is silent under NODE_ENV=test regardless.

const CLEAR_LINE = "\x1b[2K";
const REDRAW_THROTTLE_MS = 80;
const FALLBACK_THROTTLE_MS = 3000;

const frames = [];

const disabled =
  process.env.PROGRESS === "0" ||
  process.env.NO_PROGRESS === "1" ||
  process.env.NODE_ENV === "test";
const sticky = !disabled && !!process.stdout.isTTY;
const fallback = !disabled && !process.stdout.isTTY;

let realStdoutWrite = null;
let realStderrWrite = null;
const realLog = console.log.bind(console);

let patched = false;
let exitHooked = false;
let lineOnScreen = false;
// True when real output is sitting mid-line (last chunk had no trailing
// newline), so the status line must break to its own line first.
let pendingNewline = false;
let redrawTimer = null;
let lastFallback = 0;

function format() {
  const percentageFrame = frames.filter(function (f) {
    return f.percentage;
  })[0];
  let prefix = "";

  if (percentageFrame) {
    const percentageIndex =
      percentageFrame.context.index == null
        ? percentageFrame.index
        : percentageFrame.context.index;
    const percentage = percentageFrame.total
      ? Math.round((percentageIndex / percentageFrame.total) * 100)
      : 0;
    prefix = percentage + "%  ";
  }

  return (
    prefix +
    frames
      .map(function (f) {
        const displayIndex =
          f.context.index == null ? f.index : f.context.index;
        const detail = f.context.detail ? " " + f.context.detail : "";
        return (
          f.label +
          detail +
          " (" +
          displayIndex +
          "/" +
          (f.total == null ? "?" : f.total) +
          ")"
        );
      })
      .join("  ")
  );
}

function writeRaw(str) {
  realStdoutWrite.call(process.stdout, str);
}

function eraseLine() {
  if (!lineOnScreen) return;
  writeRaw("\r" + CLEAR_LINE);
  lineOnScreen = false;
}

function drawLine() {
  if (!frames.length) return;
  // Real output is sitting mid-line (a write with no trailing newline).
  // Don't pin the status line over it - wait for the next newline-
  // terminated write, so a logical line emitted as write("foo");
  // write("bar\n") stays "foobar" rather than being split in two.
  if (pendingNewline) return;
  writeRaw(format());
  lineOnScreen = true;
}

function scheduleRedraw() {
  if (!sticky || redrawTimer) return;
  redrawTimer = setTimeout(function () {
    redrawTimer = null;
    eraseLine();
    drawLine();
  }, REDRAW_THROTTLE_MS);
  if (redrawTimer.unref) redrawTimer.unref();
}

function makePatchedWrite(stream, real) {
  return function (chunk) {
    eraseLine();
    const ret = real.apply(stream, arguments);
    const str = typeof chunk === "string" ? chunk : String(chunk);
    if (str.length) pendingNewline = str.charAt(str.length - 1) !== "\n";
    drawLine();
    return ret;
  };
}

function install() {
  if (!sticky || patched) return;
  patched = true;
  realStdoutWrite = process.stdout.write;
  realStderrWrite = process.stderr.write;
  process.stdout.write = makePatchedWrite(process.stdout, realStdoutWrite);
  process.stderr.write = makePatchedWrite(process.stderr, realStderrWrite);
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", teardown);
  }
}

function teardown() {
  if (!patched) return;
  eraseLine();
  process.stdout.write = realStdoutWrite;
  process.stderr.write = realStderrWrite;
  patched = false;
}

function maybeFallbackLog(force) {
  if (!fallback || !frames.length) return;
  const now = Date.now();
  if (!force && now - lastFallback < FALLBACK_THROTTLE_MS) return;
  lastFallback = now;
  realLog("progress: " + format());
}

function onChange(force) {
  if (sticky) scheduleRedraw();
  else if (fallback) maybeFallbackLog(force);
}

// push(label[, total[, options]]) -> handle. total may be null/undefined when
// unknown; call handle.setTotal(n) later once it is known. Pass
// { percentage: true } to prefix the whole nested status with this frame's
// progress. setContext({ detail, index }) identifies an active item without
// changing the completed-item count advanced by tick().
function push(label, total, options) {
  options = options || {};
  const frame = {
    label: label,
    index: 0,
    total: total == null ? null : total,
    percentage: !!options.percentage,
    context: {},
  };
  frames.push(frame);
  install();
  // Show the 0/N state right away, so a slow or hanging first item still
  // renders an indicator before it calls tick().
  onChange(false);

  const handle = {
    tick: function (n) {
      frame.index += n || 1;
      onChange(false);
      return handle;
    },
    setIndex: function (n) {
      frame.index = n;
      onChange(false);
      return handle;
    },
    setTotal: function (n) {
      frame.total = n;
      onChange(false);
      return handle;
    },
    setContext: function (context) {
      frame.context = context || {};
      onChange(false);
      return handle;
    },
    pop: function () {
      const i = frames.indexOf(frame);
      if (i === -1) return handle;

      // When the outermost frame finishes, emit one final line so a
      // completed run's last record reads N/N - even when the whole run
      // fit inside the fallback throttle window. Inner frames stay
      // throttled: a long run pops one frame per view.
      const outermost = frames.length === 1;
      const finalLine = outermost ? format() : null;

      frames.splice(i, 1);

      if (outermost) {
        if (fallback && finalLine) realLog("progress: " + finalLine);
        if (sticky && redrawTimer) {
          clearTimeout(redrawTimer);
          redrawTimer = null;
        }
        teardown();
      } else {
        // Time-throttled in fallback mode: a long run pops a frame per
        // view, which must not mean a log line per view.
        onChange(false);
      }

      return handle;
    },
  };

  return handle;
}

module.exports = { push: push };
