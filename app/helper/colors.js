// Terminal colours for scripts and debug output, on Node's util.styleText.
// Each style takes the same arguments as console.log, joins them with spaces
// and wraps the result in the style. styleText leaves the text plain when
// stdout isn't a terminal or NO_COLOR is set.
const { styleText, inspect } = require("util");

const STYLES = ["red", "green", "yellow", "cyan", "dim", "underline"];

const text = (arg) => (typeof arg === "string" ? arg : inspect(arg));

const colors = {};

for (const style of STYLES)
  colors[style] = (...args) => styleText(style, args.map(text).join(" "));

module.exports = colors;
