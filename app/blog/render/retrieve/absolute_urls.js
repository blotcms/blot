/*

This function accepts some HTML and will resolve any relative
URLs against the host for the particular request. This is only
used in a site's RSS feed and should eventually be deprecated,
probably, since it's expensive to do this at render time.

For example, assuming the request is served from 'example.com'
over HTTPS, this lambda will transform:
<img src="/abc.png">    -->   <img src="https://example.com/abc.png">
It checks the 'src', 'href', 'poster' and 'srcset' attributes.

Use it like this:
{{#absolute_urls}}
  {{{entry.html}}}
{{/absolute_urls}}

*/
const cheerio = require("cheerio");
const debug = require("debug")("blot:render:absolute_urls");
const asRetriever = require("../../lib/asRetriever");

// A path on this site. //example.com/a.jpg is another site's address.
const isRelative = (url) => !!url && url[0] === "/" && url[1] !== "/";

// Candidates are separated by a comma, which can follow a size (2x, 300w) with
// no space. A comma anywhere else is part of a URL.
const absoluteSrcset = (base, srcset) =>
  srcset.replace(
    /(^\s*|,\s+|\s[\d.]+[wx]\s*,\s*)\/(?!\/)/g,
    (match, before) => before + base + "/"
  );

function absolute_urls(base, $) {
  try {
    $("[href], [src], [srcset], [poster]").each(function () {
      for (const name of ["href", "src", "poster"]) {
        const url = $(this).attr(name);
        if (isRelative(url)) $(this).attr(name, base + url);
      }

      const srcset = $(this).attr("srcset");
      if (srcset) $(this).attr("srcset", absoluteSrcset(base, srcset));
    });
  } catch (e) {
    debug(e);
  }

  return $;
}

module.exports = asRetriever(function (req, res) {
  return function () {
    return function (text, render) {
      const base = req.protocol + "://" + (req.originalHost || req.get("host"));

      text = render(text);

      const $ = cheerio.load(text, null, false);

      absolute_urls(base, $);
      text = $.html();

      return text;
    };
  };
});

// We also want to use this function in encode_xml
// so we export it without the callback wrapper.
module.exports.absolute_urls = absolute_urls;
