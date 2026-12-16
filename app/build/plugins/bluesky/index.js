/* from bluesky docs:

oEmbed Endpoint

The official oEmbed endpoint for Bluesky posts is https://embed.bsky.app/oembed, which accepts the following HTTP GET query parameters:

    url (required): bsky.app or AT-URI pointing to a post
    format (optional): json is the default and only supported format
    maxwidth (optional, integer): range is 220 to 600; default is 600
    maxheight (optional, integer): part of oEmbed specification, but not used for Bluesky post embeds

The rendered height of posts is not known until rendered, so the maxheight is ignored and the height field in the response JSON is always null. This follows the precedent of Twitter tweet embeds.

The oEmebd response contains roughly the same HTML snippet as found at embed.bsky.app, with the same public content policy mentioned above.

The HTTP URL patterns which the oEmbed endpoint supports are:

    https://bsky.app/profile/:user/post/:id: post embeds

You can learn more about oEmbed at https://oembed.com. Bluesky is a registered provider, included in the JSON directory at https://oembed.com/providers.json.

*/

const eachConcurrent = require("../eachElConcurrent");
const Url = require("url");
const fetch = require("../fetchWithTimeout");
const { report } = require("../../flags");

// The link stays in the post, so it still works; the flag says it wasn't
// embedded
function failed(href) {
  report({ code: "EMBED_FAILED", targets: [href] });
}

async function render($) {
  await eachConcurrent($, "a", lookup, apply);

  async function lookup(el) {
    let href, host, text;

    try {
      href = $(el).attr("href");
      text = $(el).text();
      host = Url.parse(href).host;
    } catch (e) {
      return;
    }

    // Ensure we managed to extract everything from the url
    if (!href || !text || !host) return;

    // Look for bare links
    if (href !== text) return;

    // which point to a post on bluesky
    if (host !== "bsky.app") return;

    const params = {
      url: href,
      format: "json",
      maxwidth: 600,
    };

    const oembedUrl =
      "https://embed.bsky.app/oembed?" + new URLSearchParams(params).toString();

    // A failed request or response is skipped, leaving the link as it was
    try {
      const res = await fetch(oembedUrl);
      const data = await res.json();

      if (!data || !data.html) return { href, failed: true };

      return { href, html: data.html };
    } catch (e) {
      return { href, failed: true };
    }
  }

  function apply(el, result) {
    if (result.failed) return failed(result.href);
    $(el).replaceWith(result.html);
  }
}

module.exports = {
  render,
  category: "embeds",
  title: "Bluesky",
  description: "Embed posts from Bluesky links",
};
