const esbuild = require("esbuild");

// The browsers the dashboard supports: esbuild won't write newer syntax than
// these understand (no nesting, for example), and lowers it where it can.
const TARGETS = ["chrome60", "edge79", "firefox60", "safari11"];

// Minifies CSS with esbuild. CSS it can't parse comes back as it was, so a
// stylesheet with a mistake in it is served unminified rather than broken.
function minifyCSS(css) {
  css = css || "";

  try {
    return esbuild
      .transformSync(css, {
        loader: "css",
        minify: true,
        target: TARGETS,
        logLevel: "silent",
      })
      .code.trimEnd();
  } catch (err) {
    return css;
  }
}

minifyCSS.TARGETS = TARGETS;

module.exports = minifyCSS;
