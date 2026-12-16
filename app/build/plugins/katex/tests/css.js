const fs = require("fs");
const path = require("path");
const { DISPLAY_OVERFLOW } = require("../build-css");

// The stylesheets build-css.js writes must match the installed katex: run it
// after a bump (node app/build/plugins/katex/build-css.js)
describe("katex stylesheets", function () {
  const root = path.resolve(__dirname, "../../../../..");
  const version = require("katex/package.json").version;

  [
    "app/build/plugins/katex/public.css",
    "app/templates/source/magazine/css-katex.css",
    "app/views/css/tex.css",
  ].forEach((file) => {
    const css = fs.readFileSync(path.join(root, file), "utf8");

    it(file + " is the installed katex's stylesheet", function () {
      expect(css).toContain('content:"' + version + '"');
    });

    it(file + " scrolls wide display equations", function () {
      expect(css.replace(/\n/g, "")).toContain(DISPLAY_OVERFLOW);
    });
  });
});
