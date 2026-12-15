const fetch = require("../fetchWithTimeout");

const ERROR_MESSAGE = "Could not retrieve track properties";

// soundcloud.com, www. and m. only. The anchors matter: the host check is the
// only thing between a link in a post and a request from this server.
const SOUNDCLOUD_HOST = /^(www\.|m\.)?soundcloud\.com$/i;

// Pages under /<artist>/<name> that are not a track
const NOT_A_TRACK = new Set([
  "sets",
  "tracks",
  "albums",
  "reposts",
  "likes",
  "following",
  "followers",
  "comments",
  "popular-tracks",
  "spotlight",
]);

// First path segments that are SoundCloud's own pages, not an artist
const NOT_AN_ARTIST = new Set([
  "discover",
  "search",
  "you",
  "stream",
  "upload",
  "charts",
  "feed",
  "settings",
  "pages",
  "terms-of-use",
  "popular",
  "messages",
  "notifications",
  "people",
  "tags",
  "mobile",
  "jobs",
  "imprint",
  "oembed",
  "player",
]);

const SEGMENT = /^[a-z0-9_.~%-]+$/i;

// A track is /<artist>/<track>, a set is /<artist>/sets/<name>. Returns the
// path segments, or undefined for a profile or any other page.
function embeddablePath(pathname) {
  const segments = (pathname || "").split("/").filter(Boolean);
  if (!segments.length || !segments.every((s) => SEGMENT.test(s))) return;
  if (NOT_AN_ARTIST.has(segments[0].toLowerCase())) return;
  if (segments.length === 2 && !NOT_A_TRACK.has(segments[1].toLowerCase()))
    return segments;
  if (segments.length === 3 && segments[1].toLowerCase() === "sets")
    return segments;
}

// Like bandcamp.js, this never passes the raw href on: the host is pinned,
// and the address sent to SoundCloud's oEmbed endpoint is rebuilt from the
// validated host and path (no credentials, port or query), with redirects
// not followed. The iframe is built here from the player address in the
// response, not taken from the `html` SoundCloud returns.
async function soundcloud(href) {
  try {
    let parsed;

    try {
      parsed = new URL(href);
    } catch (e) {
      throw new Error(ERROR_MESSAGE, { cause: e });
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
      throw new Error(ERROR_MESSAGE);

    if (!SOUNDCLOUD_HOST.test(parsed.hostname)) throw new Error(ERROR_MESSAGE);

    const segments = embeddablePath(parsed.pathname);

    if (!segments) throw new Error(ERROR_MESSAGE);

    const canonical = "https://soundcloud.com/" + segments.join("/");

    const res = await fetch(
      "https://soundcloud.com/oembed?format=json&url=" +
        encodeURIComponent(canonical),
      { redirect: "manual" }
    );

    if (!res.ok) throw new Error(ERROR_MESSAGE);

    const body = await res.json();

    if (!body || typeof body.html !== "string") throw new Error(ERROR_MESSAGE);

    // The player's address, from the iframe in the response. It is checked,
    // then rebuilt, so nothing else in `html` reaches the page.
    const match = body.html.match(/<iframe[^>]*?\ssrc=(["'])(.*?)\1/i);

    if (!match) throw new Error(ERROR_MESSAGE);

    let player;

    try {
      player = new URL(match[2].replace(/&amp;/g, "&"));
    } catch (e) {
      throw new Error(ERROR_MESSAGE, { cause: e });
    }

    if (
      player.protocol !== "https:" ||
      player.hostname !== "w.soundcloud.com" ||
      player.port ||
      player.username ||
      player.password ||
      player.pathname !== "/player/"
    )
      throw new Error(ERROR_MESSAGE);

    const height = Number(body.height);

    if (!Number.isInteger(height) || height < 80 || height > 1000)
      throw new Error(ERROR_MESSAGE);

    player.searchParams.set("auto_play", "false");

    // URL.href percent-encodes quotes, angle brackets and spaces; only & is
    // left, escaped for the attribute.
    const src = player.href.replace(/&/g, "&amp;");

    // The zero-width div is the same mobile Safari workaround the other
    // players use. The container is not a videoContainer: the height is
    // fixed, not a ratio.
    return `<div style="width:0;height:0"> </div><div class="soundcloud"><iframe width="100%" height="${height}" scrolling="no" frameborder="no" allow="autoplay" src="${src}"></iframe></div>`;
  } catch (error) {
    throw new Error(ERROR_MESSAGE, { cause: error });
  }
}

soundcloud.embeddablePath = embeddablePath;

module.exports = soundcloud;
