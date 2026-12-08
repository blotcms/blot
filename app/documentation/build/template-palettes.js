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
    name: "Paper",
    background: "#ffffff",
    highlight: "#e4ebfa",
    accent: "#2f5fd0",
    link: "#2f5fd0",
    text: "#1a1a1a",
  },
  {
    name: "Linen",
    background: "#f5f0e8",
    highlight: "#e7dccb",
    accent: "#b8562f",
    link: "#9a4424",
    text: "#2b2620",
  },
  {
    name: "Sage",
    background: "#f2f4ef",
    highlight: "#d9e3d6",
    accent: "#5c8a68",
    link: "#3d6b4b",
    text: "#222b25",
  },
  {
    name: "Sun",
    background: "#fffdf3",
    highlight: "#fff0b3",
    accent: "#f2c230",
    link: "#7a5c00",
    text: "#26241f",
  },
  {
    name: "Night",
    background: "#141414",
    highlight: "#3a3322",
    accent: "#f2c230",
    link: "#f2c230",
    text: "#ebebeb",
  },
  {
    name: "Ink",
    background: "#0f1b2d",
    highlight: "#1f3456",
    accent: "#7fb2ff",
    link: "#8fbcff",
    text: "#dde5f0",
  },
  {
    name: "Ember",
    background: "#1c1412",
    highlight: "#4a2620",
    accent: "#ff6a4d",
    link: "#ff8066",
    text: "#f0e6e2",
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

// The strip a palette shows, in the same order for every palette: the
// background, the text, the accent, then the link and highlight colours,
// each once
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
  ].map((color) => ({ color }));

// The palettes for a template whose colours are `colors` (its colour
// inputs, { key, value }): its own first, then each of PALETTES on the keys
// it has. [] if it has none of the keys.
module.exports = function palettesFor(colors) {
  const keys = colors.map(({ key }) => key).filter((key) => ROLES[key]);
  if (!keys.length) return [];

  const own = {};
  for (const { key, value } of colors)
    if (ROLES[key]) own[key] = tinycolor(value).toHexString();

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

  const palettes = [{ name: "Its own colors", values: own }].concat(
    PALETTES.map((palette) => ({
      name: palette.name,
      values: Object.fromEntries(
        keys.map((key) => [key, valueFor(key, palette)])
      ),
    }))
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
