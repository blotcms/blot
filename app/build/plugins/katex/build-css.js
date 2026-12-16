// Writes Blot's copies of KaTeX's stylesheet from the installed katex package.
// Run it after bumping katex: node app/build/plugins/katex/build-css.js
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../../../..");

// Where each copy lives, the path it serves KaTeX's fonts from and whether
// to write one rule per line, for a copy people read and edit
const OUTPUTS = [
  // Appended to blogs' stylesheets by {{{app_css}}}
  ["app/build/plugins/katex/public.css", "/plugins/katex/files/", false],
  // The Magazine template's own copy
  [
    "app/templates/source/magazine/css-katex.css",
    "/plugins/katex/files/",
    true,
  ],
  // The documentation's math (app/documentation/tools/tex.js)
  ["app/views/css/tex.css", "/katex/", false],
];

// A display equation wider than the page scrolls on its own instead of
// pushing the page sideways. The padding keeps tall glyphs and descenders
// inside the box, so overflow-y: hidden doesn't clip them.
const DISPLAY_OVERFLOW =
  ".katex-display{overflow-x:auto;overflow-y:hidden;padding:.25em 0}";

function build() {
  const css = fs.readFileSync(
    require.resolve("katex/dist/katex.min.css"),
    "utf8"
  );

  for (const [file, fonts, perLine] of OUTPUTS) {
    let out = (css.trim() + DISPLAY_OVERFLOW).replace(
      /url\(fonts\//g,
      "url(" + fonts
    );
    if (perLine) out = out.replace(/\}/g, "}\n");
    fs.writeFileSync(path.join(ROOT, file), out);
  }
}

if (require.main === module) build();

module.exports = { build, DISPLAY_OVERFLOW };
