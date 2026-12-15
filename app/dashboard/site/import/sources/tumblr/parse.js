// Reads a page of Tumblr's public v1 API (https://<blog>.tumblr.com/api/read/json),
// which needs no key and lists every public post, 50 at a time:
//
//   var tumblr_api_read = { tumblelog, "posts-start", "posts-total", posts: [...] };
//
// Posts made with the current editor all come back as type "regular" with
// their HTML in regular-body. Older posts keep their own type and fields.

const PREFIX = /^\s*var\s+tumblr_api_read\s*=\s*/;

function readPage(text) {
  const body = String(text || "")
    .replace(PREFIX, "")
    .replace(/;\s*$/, "");
  let page;
  try {
    page = JSON.parse(body);
  } catch (e) {
    throw new Error("Tumblr didn't return this blog's posts.", { cause: e });
  }
  if (!page || !Array.isArray(page.posts))
    throw new Error("Tumblr didn't return this blog's posts.");
  return {
    total: Number(page["posts-total"]) || 0,
    title: (page.tumblelog && page.tumblelog.title) || "",
    posts: page.posts.filter((post) => post && typeof post === "object"),
  };
}

function attribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function text(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const str = (value) => (typeof value === "string" ? value : "");
const http = (value) => /^https?:\/\//i.test(str(value));

// The largest size Tumblr lists for a photo
function photoURL(photo) {
  for (const size of [1280, 500, 400, 250, 100, 75]) {
    const url = photo["photo-url-" + size];
    if (http(url)) return url;
  }
}

function image(url, caption) {
  return (
    `<figure><img src="${attribute(url)}">` +
    (caption ? `<figcaption>${caption}</figcaption>` : "") +
    "</figure>"
  );
}

// The post's body as HTML, and a title where the post type has one
function body(post) {
  switch (post.type) {
    case "photo": {
      const photos =
        Array.isArray(post.photos) && post.photos.length ? post.photos : [post];
      const images = photos
        .map(
          (photo) =>
            photoURL(photo) && image(photoURL(photo), str(photo.caption))
        )
        .filter(Boolean)
        .join("\n");
      const link = http(post["photo-link-url"])
        ? `<p><a href="${attribute(post["photo-link-url"])}">${text(post["photo-link-url"])}</a></p>`
        : "";
      return { html: images + link + str(post["photo-caption"]) };
    }
    case "link": {
      const url = str(post["link-url"]);
      const label = str(post["link-text"]) || text(url);
      return {
        title: post["link-text"],
        html:
          (http(url) ? `<p><a href="${attribute(url)}">${label}</a></p>` : "") +
          str(post["link-description"]),
      };
    }
    case "quote":
      return {
        html:
          `<blockquote>${str(post["quote-text"])}</blockquote>` +
          (post["quote-source"] ? `<p>${str(post["quote-source"])}</p>` : ""),
      };
    case "conversation": {
      const lines = Array.isArray(post.conversation)
        ? post.conversation
            .map(
              (line) =>
                `<p><strong>${text(str(line.label))}</strong> ${text(str(line.phrase))}</p>`
            )
            .join("\n")
        : `<p>${text(str(post["conversation-text"]))}</p>`;
      return { title: post["conversation-title"], html: lines };
    }
    case "video":
      return {
        html:
          (http(post["video-source"])
            ? `<p>${text(post["video-source"])}</p>`
            : str(post["video-player"])) + str(post["video-caption"]),
      };
    case "audio":
      return {
        title: post["id3-title"],
        html:
          str(post["audio-player"] || post["audio-embed"]) +
          str(post["audio-caption"]),
      };
    case "answer":
      return {
        html:
          `<blockquote>${str(post.question)}</blockquote>` + str(post.answer),
      };
    default:
      return { title: post["regular-title"], html: str(post["regular-body"]) };
  }
}

// The post's path on its blog: /post/<id>/<slug>, which Tumblr keeps
// redirecting to for a blog on its own domain
function permalink(post) {
  try {
    return new URL(post["url-with-slug"] || post.url).pathname;
  } catch (e) {
    return undefined;
  }
}

function toEntry(post) {
  const { title, html } = body(post);
  const seconds = Number(post["unix-timestamp"]);
  const date =
    Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;

  return {
    id: String(post.id || ""),
    title: str(title)
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
    slug: str(post.slug) || String(post.id || ""),
    html,
    page: false,
    draft: false,
    permalink: permalink(post),
    summary: "",
    tags: Array.isArray(post.tags)
      ? post.tags.filter((tag) => typeof tag === "string")
      : [],
    dateStamp: date,
    created: date,
    updated: date,
    metadata: {},
  };
}

function isReblog(post) {
  return !!(post["reblogged-from-url"] || post["reblogged-root-url"]);
}

// The blog's hostname, from what was typed: "name", "name.tumblr.com",
// "https://www.tumblr.com/name" or a blog's own domain
function parseBlog(input) {
  const raw = String(input || "").trim();
  const invalid = () =>
    new Error(
      "Please enter your Tumblr blog's address, like example.tumblr.com"
    );
  if (!raw) throw invalid();
  if (/^[a-z0-9-]{1,64}$/i.test(raw)) return raw.toLowerCase() + ".tumblr.com";

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
  } catch (e) {
    throw invalid();
  }
  const host = url.hostname.toLowerCase();
  if (host === "tumblr.com" || host === "www.tumblr.com") {
    const name = url.pathname.split("/").filter(Boolean)[0];
    if (!name || !/^[a-z0-9-]{1,64}$/i.test(name)) throw invalid();
    return name.toLowerCase() + ".tumblr.com";
  }
  if (!host.includes(".")) throw invalid();
  return host;
}

module.exports = { readPage, toEntry, isReblog, parseBlog, body };
