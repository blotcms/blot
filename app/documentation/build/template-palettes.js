const tinycolor = require("tinycolor2");

// The colour palettes a template's page offers to try on its demo
// (templates/template.html, js/template-customise.js), in place of a
// picker per colour. Each palette sets five roles; a template takes the
// ones its locals have a key for (ROLES), so a palette never adds a colour
// the template doesn't use. Light and dark ones both, every text and link
// colour readable on its background (a contrast of at least 4.5, the link
// on the highlight too).
const PALETTES = [
  {
    name: "Linen",
    background: "#f5f0e8",
    highlight: "#e7dccb",
    accent: "#b8562f",
    link: "#9a4424",
    text: "#2b2620",
    syntax_highlighter: "gruvbox-light-soft",
  },
  {
    name: "Paper",
    background: "#ffffff",
    highlight: "#e4ebfa",
    accent: "#2f5fd0",
    link: "#2f5fd0",
    text: "#1a1a1a",
    syntax_highlighter: "github",
  },
  {
    name: "Night",
    background: "#141414",
    highlight: "#3a3322",
    accent: "#f2c230",
    link: "#f2c230",
    text: "#ebebeb",
    syntax_highlighter: "gruvbox-dark-hard",
  },
  {
    name: "Ink",
    background: "#0f1b2d",
    highlight: "#1f3456",
    accent: "#7fb2ff",
    link: "#8fbcff",
    text: "#dde5f0",
    syntax_highlighter: "night-owl",
  },
];

// The template locals each role sets. Other colours (Documentation's
// green, red and yellow) keep the template's own.
const ROLES = {
  background_color: "background",
  text_color: "text",
  link_color: "link",
  accent_color: "accent",
  highlight_color: "highlight",
};

// The circles a palette shows, in the same order for every palette, three
// at most: the background, the text and the accent, or, for a template
// without one of those, the link then the highlight colour; each once
const SWATCH_ORDER = [
  "background_color",
  "text_color",
  "accent_color",
  "link_color",
  "highlight_color",
];

const swatchesFor = (values) =>
  [
    ...new Set(
      SWATCH_ORDER.filter((key) => values[key]).map((key) =>
        values[key].toLowerCase()
      )
    ),
  ]
    .slice(0, 3)
    .map((color) => ({ color }));

// Whether a template's own colours have a dark background, so the four it
// offers are always two light and two dark
const isDark = (values) =>
  Boolean(values.background_color) &&
  tinycolor(values.background_color).isDark();

// The palettes for a template whose colours are `colors` (its colour
// inputs, { key, value }), four of them, each with code colours to suit
// (syntax_highlighter, a theme in blog/static/syntax-highlighter) when the
// template has a syntax_highlighter of its own (Documentation), given as
// `syntaxHighlighter`, its theme's id: its own first, then PALETTES on
// the keys it has, light ones first, dropping one of the kind its own is,
// light or dark, so there are two of each. [] if it has none of the keys.
module.exports = function palettesFor(colors, syntaxHighlighter) {
  const keys = colors.map(({ key }) => key).filter((key) => ROLES[key]);
  if (!keys.length) return [];

  const own = {};
  for (const { key, value } of colors)
    if (ROLES[key]) own[key] = tinycolor(value).toHexString();
  if (syntaxHighlighter) own.syntax_highlighter = syntaxHighlighter;

  // The templates with an accent set text in it: Notebook its links, titles
  // and sidebar, Profile its last menu link, on the background and, on
  // hover, the highlight. So a palette's accent goes in only where it is
  // readable on both; otherwise (Sun's yellow, Linen's and Sage's muted
  // ones) the palette's link colour takes its place.
  const readable = (color, palette) =>
    tinycolor.readability(color, palette.background) >= 4.5 &&
    tinycolor.readability(color, palette.highlight) >= 4.5;

  const valueFor = (key, palette) =>
    key === "accent_color" && !readable(palette.accent, palette)
      ? palette.link
      : palette[ROLES[key]];

  const others = PALETTES.map((palette) => ({
    name: palette.name,
    dark: tinycolor(palette.background).isDark(),
    values: Object.assign(
      Object.fromEntries(keys.map((key) => [key, valueFor(key, palette)])),
      syntaxHighlighter
        ? { syntax_highlighter: palette.syntax_highlighter }
        : {}
    ),
  }));
  const ownIsDark = isDark(own);
  const light = others.filter((palette) => !palette.dark);
  const dark = others.filter((palette) => palette.dark);

  const palettes = [{ name: "Its own colors", values: own }].concat(
    ownIsDark ? light.slice(0, 2) : light.slice(0, 1),
    ownIsDark ? dark.slice(0, 1) : dark.slice(0, 2)
  );

  return palettes.map(({ name, values }, index) => ({
    name,
    index,
    checked: index === 0,
    // Computed here, not with a section inside the attribute, which the
    // Mustache renderer can misparse (views/AGENTS.md)
    className:
      "template-choice template-palette" + (index === 0 ? " is-checked" : ""),
    json: JSON.stringify(values),
    swatches: swatchesFor(values),
  }));
};

module.exports.PALETTES = PALETTES;
