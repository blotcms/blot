const FONTS = require("../../blog/static/fonts");
const specimen = require("../../blog/static/fonts/specimen");

// The fonts a template's page offers to try on its demo (templates/
// template.html, js/template-customise.js), in place of the template
// editor's full list: two serif, two sans and a mono, each shown
// as its specimen, the image of its name drawn in it. A template with more
// than one font setting gets them as pairs: the main font, which names the
// pair, and the font its other settings (titles, headings) take.
const PAIRS = [
  ["source-serif", "source-sans"],
  ["eb-garamond", "cormorant"],
  ["inter", "newsreader"],
  ["space-grotesk", "space-mono"],
  ["plex-mono", "plex-sans"],
];

const BY_ID = new Map(FONTS.map((font) => [font.id, font]));

for (const pair of PAIRS)
  for (const id of pair)
    if (!BY_ID.has(id))
      throw new Error("No font " + id + " for template pages");

const kind = (font) => (font.tags || [])[0];

// The setting the pair is named for: the body text's font
const mainKey = (keys) =>
  ["font", "text_font", "body_font"].find((key) => keys.includes(key)) ||
  keys[0];

// The font settings of a template (dashboard/site/template/load/
// font-inputs, { key, label, value }) as one group of five choices: its
// own fonts first and picked, then the pairs. Its own main font, if it
// isn't one of the pairs', takes the place of the last pair of its kind, or
// the last of all, so there are always five. The page adds a sixth card after them, on to
// the list of every font (templates/fonts.html). [] if it has no font setting.
module.exports = function fontsFor(inputs) {
  if (!inputs.length) return [];

  const keys = inputs.map(({ key }) => key);
  const main = mainKey(keys);
  const ownIDs = Object.fromEntries(
    inputs
      .filter(({ value }) => value && BY_ID.has(value.id))
      .map(({ key, value }) => [key, value.id])
  );
  // A main font without one (Magazine's) is the browser's default, serif
  if (!ownIDs[main]) ownIDs[main] = "system-serif";
  const own = BY_ID.get(ownIDs[main]);

  // A pair's fonts for each setting: the main font for the main one, the
  // other for the rest
  const valuesFor = ([first, second]) =>
    Object.fromEntries(keys.map((key) => [key, key === main ? first : second]));

  let pairs = PAIRS.slice();
  if (own) {
    const others = pairs.filter(([first]) => first !== own.id);
    if (others.length === pairs.length) {
      const sameKind = others.filter(
        ([first]) => kind(BY_ID.get(first)) === kind(own)
      );
      const drop = sameKind.length
        ? sameKind[sameKind.length - 1]
        : others[others.length - 1];
      pairs = others.filter((pair) => pair !== drop);
    } else {
      pairs = others;
    }
  }

  const options = (own ? [{ id: own.id, values: ownIDs, checked: true }] : [])
    .concat(
      pairs.map((pair) => ({
        id: pair[0],
        values: valuesFor(pair),
        checked: false,
      }))
    )
    .map(({ id, values, checked }) => {
      const font = BY_ID.get(id);
      return {
        id,
        name: font.name,
        stack: font.stack,
        checked,
        json: JSON.stringify(values),
        // Computed here, not with a section inside the attribute, which the
        // Mustache renderer can misparse (views/AGENTS.md)
        className:
          "template-choice template-font" + (checked ? " is-checked" : ""),
        ...specimen(font),
      };
    });

  return [{ options }];
};

module.exports.PAIRS = PAIRS;
