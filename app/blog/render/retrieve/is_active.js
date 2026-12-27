const normalize = require("../../../helper/urlNormalizer");
const asRetriever = require("../../lib/asRetriever");

module.exports = asRetriever(function (req, res) {
  return function () {
    const url = normalize(req.url) || "/";

    return function (text, render) {
      // The path can come from a variable: {{#is_active}}{{url}}{{/is_active}},
      // whose slashes Mustache escapes
      const link = (render ? render(text) : text)
        .trim()
        .replace(/&#x2F;/g, "/");

      return link && normalize(link) === url ? "active" : "";
    };
  };
});
