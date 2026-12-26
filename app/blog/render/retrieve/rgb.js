// This is useful for maniplating colors for producing
// lower-opacity versions of the color, e.g.
// background: rgba({{#rgb}}{{text_color}}{{/rgb}}, 0.1);
const tinyColor = require("tinycolor2");
const asRetriever = require("../../lib/asRetriever");

module.exports = asRetriever(function (req, res) {
  return function () {
    return function (text, render) {
      text = render(text);

      const color = tinyColor(text.trim());

      // tinycolor reads anything it doesn't know as black. Returned as written,
      // the browser ignores the declaration instead.
      if (!color.isValid()) return text;

      const { r, g, b } = color.toRgb();
      return `${r}, ${g}, ${b}`;
    };
  };
});
