// The page is fetched and parsed in the sandbox (sandbox/fetch, kind "html",
// extraction "og-video"): Node never parses what bandcamp's server sent.
const sandboxFetch = require("../../../sandbox/fetch");
const client = require("../../../models/client");

const ERROR_MESSAGE = "Could not retrieve song properties";

// A rebuild of a post would otherwise fetch every Bandcamp link again. The
// embed (a few hundred bytes) is kept by URL for a day, a failure for ten
// minutes so a page that was down is tried again soon.
const CACHE_PREFIX = "cache:bandcamp:";
const SUCCESS_TTL_SECONDS = 24 * 60 * 60;
const FAILURE_TTL_SECONDS = 10 * 60;
const FAILED = "failed";

// bandcamp.com or <artist>.bandcamp.com, nothing else.
const BANDCAMP_HOST = /^([a-z0-9-]+\.)*bandcamp\.com$/i;

// Bandcamp is not an oEmbed provider, so unlike the other video embeds this
// one scrapes the target page itself. To keep that from being an SSRF sink it
// never fetches the raw user href: the host is pinned to bandcamp.com, the
// URL is rebuilt from just the validated host + path (no scheme downgrade,
// no credentials, no port, no query), and redirects are not followed - a
// 3xx (or anything non-2xx) is treated as "not a bandcamp track". The jail's
// egress filter is the second line, as for every fetch of a user's URL.
async function bandcamp(href) {
  try {
    let parsed;

    try {
      parsed = new URL(href);
    } catch (e) {
      throw new Error(ERROR_MESSAGE, { cause: e });
    }

    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (!BANDCAMP_HOST.test(host)) {
      throw new Error(ERROR_MESSAGE);
    }

    if (!path || !path.match(/\/(album|track)/)) {
      throw new Error(ERROR_MESSAGE);
    }

    // Rebuild from validated parts - never fetch `href` directly.
    const safeUrl = "https://" + host + parsed.pathname;

    const cacheKey = CACHE_PREFIX + safeUrl;
    let cached = null;

    try {
      cached = await client.get(cacheKey);
    } catch (e) {
      // The cache is only a shortcut
    }

    if (cached === FAILED) throw new Error(ERROR_MESSAGE);
    if (cached) return cached;

    const remember = async (value, ttl) => {
      try {
        await client.set(cacheKey, value, { EX: ttl });
      } catch (e) {
        // Not remembered, fetched again next time
      }
    };

    try {
      const embedHTML = await fetchEmbed(safeUrl);
      await remember(embedHTML, SUCCESS_TTL_SECONDS);
      return embedHTML;
    } catch (e) {
      await remember(FAILED, FAILURE_TTL_SECONDS);
      throw e;
    }
  } catch (error) {
    throw new Error(ERROR_MESSAGE, { cause: error });
  }
}

async function fetchEmbed(safeUrl) {
  // The player's URL and size come back from the jail as a validated
  // structure; the head of a long page is enough, so a long one is cut
  const { extracted } = await sandboxFetch.one(
    {
      url: safeUrl,
      kind: "html",
      extract: "og-video",
      redirect: "manual",
      truncate: true,
      timeoutMs: 10 * 1000,
    },
    { label: "videoEmbeds/bandcamp" }
  );

  // Checked again here: this came from a process that ran on a remote page
  const { src, width, height } = extracted;
  if (
    typeof src !== "string" ||
    !/^https?:\/\/[^\s"'<>]+$/i.test(src) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height)
  ) {
    throw new Error(ERROR_MESSAGE);
  }

  // we prepend a zero-width char because of a weird
  // bug on mobile safari where if the embed is the first child,
  // the video player will not show. This causes issues with
  // inline elements displaying (adds extra space) solution needed
  // that doesn't disrupt page layout...
  const embedHTML = `<div style="width:0;height:0"> </div><div class="videoContainer bandcamp" style="padding-bottom: ${height}px"><iframe width="${width}" height="${height}" src="${src}" frameborder="0" webkitallowfullscreen mozallowfullscreen allowfullscreen></iframe></div>`;

  return embedHTML;
}

module.exports = bandcamp;
