// Tumblr's v2 API (https://www.tumblr.com/docs/en/api/v2#posts), read with the
// consumer key in config.tumblr.key: 20 posts a page, in the legacy format
// (not NPF), each mapped onto the fields of the v1 API that ./parse.js turns
// into an entry.

const PAGE = 20;

const str = (value) => (typeof value === "string" ? value : "");

function url(host, key, offset) {
  return (
    `https://api.tumblr.com/v2/blog/${encodeURIComponent(host)}/posts` +
    `?api_key=${encodeURIComponent(key)}&limit=${PAGE}&offset=${offset}` +
    "&reblog_info=true"
  );
}

function readPage(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error("Tumblr didn't return this blog's posts.", { cause: e });
  }
  const response = json && json.response;
  if (!response || !Array.isArray(response.posts))
    throw new Error("Tumblr didn't return this blog's posts.");
  return {
    total: Number(response.total_posts) || 0,
    posts: response.posts
      .filter((post) => post && typeof post === "object")
      .map(toV1),
  };
}

// The largest copy Tumblr lists for a photo
function photoURL(photo) {
  if (!photo || typeof photo !== "object") return "";
  if (photo.original_size && str(photo.original_size.url))
    return photo.original_size.url;
  const sizes = Array.isArray(photo.alt_sizes) ? photo.alt_sizes : [];
  const widest = sizes
    .filter((size) => size && str(size.url))
    .sort((a, b) => (Number(b.width) || 0) - (Number(a.width) || 0))[0];
  return widest ? widest.url : "";
}

// The player Tumblr gives a video, largest last
function embed(player) {
  if (typeof player === "string") return player;
  if (!Array.isArray(player)) return "";
  const last = player.filter((each) => each && str(each.embed_code)).pop();
  return last ? last.embed_code : "";
}

function toV1(post) {
  const v1 = {
    id: post.id_string || String(post.id || ""),
    url: post.post_url,
    "url-with-slug": post.post_url,
    "unix-timestamp": post.timestamp,
    slug: post.slug,
    tags: post.tags,
    "reblogged-from-url": post.reblogged_from_url,
  };

  switch (post.type) {
    case "photo":
      return Object.assign(v1, {
        type: "photo",
        photos: (Array.isArray(post.photos) ? post.photos : []).map(
          (photo) => ({
            "photo-url-1280": photoURL(photo),
            caption: str(photo && photo.caption),
          })
        ),
        "photo-caption": str(post.caption),
        "photo-link-url": str(post.link_url),
      });
    case "link":
      return Object.assign(v1, {
        type: "link",
        "link-url": str(post.url),
        "link-text": str(post.title),
        "link-description": str(post.description),
      });
    case "quote":
      return Object.assign(v1, {
        type: "quote",
        "quote-text": str(post.text),
        "quote-source": str(post.source),
      });
    case "chat":
      return Object.assign(v1, {
        type: "conversation",
        "conversation-title": str(post.title),
        "conversation-text": str(post.body),
        conversation: Array.isArray(post.dialogue) ? post.dialogue : undefined,
      });
    case "video":
      return Object.assign(v1, {
        type: "video",
        "video-source": str(post.permalink_url),
        "video-player": embed(post.player),
        "video-caption": str(post.caption),
      });
    case "audio":
      return Object.assign(v1, {
        type: "audio",
        "id3-title": str(post.track_name),
        "audio-player": embed(post.player) || str(post.embed),
        "audio-caption": str(post.caption),
      });
    case "answer":
      return Object.assign(v1, {
        type: "answer",
        question: str(post.question),
        answer: str(post.answer),
      });
    default:
      return Object.assign(v1, {
        type: "regular",
        "regular-title": str(post.title),
        "regular-body": str(post.body),
      });
  }
}

module.exports = { PAGE, url, readPage, toV1 };
