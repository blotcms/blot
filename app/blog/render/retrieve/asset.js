const asRetriever = require("../../lib/asRetriever");
const BLOT_CDN_TOKEN = require("../replaceFolderLinks/cdnToken");
const folderManifestUrl = require("../folderManifestUrl");
const {
  folderTarget,
} = require("../../../models/template/util/resolveFolderLinks");

// A full URL, or a folder file already resolved to the CDN (locals which link to
// one are, see folderManifestUrl.locals)
const isAbsolute = (url) =>
  /^([a-z][a-z0-9+.-]*:)?\/\//i.test(url) || url.startsWith(BLOT_CDN_TOKEN);

module.exports = asRetriever(function (req, res) {
  return function () {
    return function (text, render) {
      // The path can come from a variable: {{#asset}}{{logo}}{{/asset}}, whose
      // slashes Mustache escapes
      let url = render(text)
        .trim()
        .replace(/&#x2F;/g, "/");

      if (isAbsolute(url)) return url;

      if (!url.startsWith("/")) url = "/" + url;

      // A file in the blog's folder goes straight to the CDN: the template's
      // manifest resolves literal {{#asset}} paths (see updateCdnManifest).
      // Anything else - a template view such as style.css, or a file which
      // doesn't exist - keeps the cache-busted URL on the blog's own host.
      const target = folderTarget(url, []);
      const cdnUrl = target && folderManifestUrl(req, target);

      if (cdnUrl) return cdnUrl;

      const [, path, query, fragment] = url.match(
        /^([^?#]*)(?:\?([^#]*))?(#.*)?$/s
      );
      const extension = (path.match(/\.[^./]*$/) || [])[0];

      if (!extension) return url;

      return (
        path +
        "?" +
        (query ? query + "&amp;" : "") +
        "cache=" +
        render("{{cacheID}}") +
        "&amp;extension=" +
        extension +
        (fragment || "")
      );
    };
  };
});
