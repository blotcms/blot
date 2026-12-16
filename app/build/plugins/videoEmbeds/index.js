const url = require("url");
const querystring = require("querystring");
const eachElConcurrent = require("build/plugins/eachElConcurrent");
const { report } = require("build/flags");

const soundcloud = require("./soundcloud");

const Players = {
  bandcamp: {
    module: require("./bandcamp"),
    // bandcamp.com or an <artist>.bandcamp.com subdomain only - the old
    // /.bandcamp.com$/ also matched notbandcamp.com / evil-bandcamp.com.
    // bandcamp.js re-checks this before it fetches anything.
    regex: /^([a-z0-9-]+\.)*bandcamp\.com$/i,
    // An album or track, not an artist's page
    embeddable: (parsed) => /\/(album|track)/i.test(parsed.pathname || ""),
  },
  soundcloud: {
    module: soundcloud,
    // soundcloud.com, www. and m. only; soundcloud.js re-checks this
    regex: /^(www\.|m\.)?soundcloud\.com$/i,
    // A track or a set, not a profile or one of SoundCloud's own pages
    embeddable: (parsed) => !!soundcloud.embeddablePath(parsed.pathname),
  },
  youtube: {
    module: require("./youtube"),
    regex: /((^|^m.|^www.)youtube.com$)|(^youtu.be$)/m,
    // A video, not a channel, playlist or the home page
    embeddable: (parsed) =>
      parsed.hostname === "youtu.be"
        ? (parsed.pathname || "").length > 1
        : !!querystring.parse(parsed.query || "").v,
  },
  vimeo: {
    module: require("./vimeo"),
    regex: /(^|^www.)vimeo.com$/m,
    // A video's numeric id, not a person's or channel's page
    embeddable: (parsed) => /\/\d+(\/|$)/.test(parsed.pathname || ""),
  },
};

async function render($) {
  // be wary of the effects of typeset's
  // auto soft hyphen insertion. this fucks
  // with the text of alink but not its href
  // we'd need to normalize both the href
  // and link text to remove space chars before
  // proceding. also url parse href gets screwy too.
  await eachElConcurrent($, "a", lookup, apply);

  async function lookup(el) {
    const href = $(el).attr("href");
    let hostname;
    let parsed;

    // Only replace links where URL
    // matches link text exactly
    if (href !== $(el).text()) return;

    try {
      parsed = url.parse(href);
      hostname = parsed.hostname;
    } catch (e) {
      return;
    }

    if (!hostname) return;

    // See if we have a method for
    // retrieving a video from this host
    let player;

    Object.values(Players).forEach((site) => {
      const test = hostname.match(site.regex);
      if (test != null && test.length > 0) {
        player = site;
      }
    });

    if (!player) return;

    // fetchPlayer is a method unique to each
    // video streaming site which takes the URL
    // and returns HTML for player if valid video
    let template;

    try {
      template = await player.module(href);
    } catch (err) {
      // The link stays in the post, so it still works; the flag says the
      // video wasn't embedded. A link to a channel or an artist's page was
      // never one to embed, so it is not flagged.
      return player.embeddable(parsed) ? { href, failed: true } : undefined;
    }

    if (!template) return;

    return { href, template };
  }

  // Lookups run concurrently, but the document is changed here, in document
  // order: two links in one paragraph each put their player after it.
  function apply(el, result) {
    if (result.failed)
      return report({ code: "EMBED_FAILED", targets: [result.href] });
    insertPlayer(el, result.template, result.href);
  }

  // This function takes the HTML code for a particular
  // video player and replaces the link element with that code
  function insertPlayer(el, template, href) {
    // If the link has siblings and is inside
    // a p tag then replace the p tag with the
    // iframe instead of inserting the iframe
    // inside the p tag, which is illegal.
    if (
      $(el).parent().length &&
      $(el).parent()[0].name === "p" &&
      $(el).parent().text() !== href
    ) {
      $(el).parent().after(template);
      $(el).replaceWith("");

      // If the link has a parent which doesn't
      // have other child nodes, then replace the
      // entire parent with the template
    } else if ($(el).parent().length) {
      $(el).parent().replaceWith(template);

      // if the link is the rootnode (rare but possible)
      // then simply replace the link with the iframe...
    } else {
      $(el).replaceWith(template);
    }
  }
}

module.exports = {
  render,
  category: "embeds",
  title: "Videos",
  description: "Embed videos or audio from media links",
};
