const FONTS = require("blog/static/fonts");
const specimen = require("blog/static/fonts/specimen");

// The fonts a template's page offers to try on its demo (templates/
// template.html, js/template-customise.js), in place of the template
// editor's full list: a few of each kind, serif, sans and mono, each shown
// as its specimen, the image of its name drawn in it
const CURATED = [
  "source-serif",
  "eb-garamond",
  "newsreader",
  "inter",
  "work-sans",
  "space-grotesk",
  "plex-mono",
  "space-mono",
];

const BY_ID = new Map(FONTS.map((font) => [font.id, font]));

for (const id of CURATED)
  if (!BY_ID.has(id)) throw new Error("No font " + id + " for template pages");

const kind = (font) => (font.tags || [])[0];

// The eight a font input shows: the template's own font first and picked,
// then the curated ones. A font of its own that isn't among them takes the
// place of the last curated one of its kind, or the last of all, so there
// are always eight.
function optionsFor(ownID) {
  const own = BY_ID.get(ownID);
  let ids = CURATED.slice();

  if (own && !ids.includes(own.id)) {
    const sameKind = ids.filter((id) => kind(BY_ID.get(id)) === kind(own));
    const drop = sameKind.length ? sameKind.pop() : ids[ids.length - 1];
    ids = [own.id].concat(ids.filter((id) => id !== drop));
  } else if (own) {
    ids = [own.id].concat(ids.filter((id) => id !== own.id));
  }

  return ids.map((id, index) => {
    const font = BY_ID.get(id);
    const checked = own ? index === 0 : false;
    return {
      id,
      name: font.name,
      stack: font.stack,
      checked,
      // Computed here, not with a section inside the attribute, which the
      // Mustache renderer can misparse (views/AGENTS.md)
      className:
        "template-choice template-font" + (checked ? " is-checked" : ""),
      ...specimen(font),
    };
  });
}

// The font inputs of a template (dashboard/site/template/load/font-inputs,
// { key, label, value }), each with its options
module.exports = function fontsFor(inputs) {
  return inputs.map(({ key, label, value }) => ({
    key,
    label,
    options: optionsFor(value && value.id),
  }));
};

module.exports.CURATED = CURATED;
