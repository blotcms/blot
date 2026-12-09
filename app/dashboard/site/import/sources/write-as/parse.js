const markdownToHTML = require("dashboard/site/import/helper/markdown_to_html");

// Write.as and every WriteFreely instance export the same JSON (the export
// page's "User + Blogs + Posts" row, from compileFullExport in WriteFreely's
// export.go). It is one object:
//
//   { username, email, created, ...,
//     collections: [ { alias, title, description, url, ...,
//                      posts: [ post, ... ] } ],
//     posts: [ post, ... ] }
//
// where each post is
//
//   { id, slug, title, body, created, updated, tags, images, language, ... }
//
// A collection is one of the account's blogs. The top-level posts are the
// ones that belong to no blog (Write.as shows them as drafts). A post's body
// is Markdown. Its slug is null when it is in no blog. The account's email
// and the blogs' stylesheets, scripts and visitor counts are never read.

const NAME_WORDS = 6;

function time(value) {
  const ms = new Date(value).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

// The path a blog's posts live under: "/" for a blog on its own domain or
// subdomain, "/alias/" for one at write.as/alias
function basePath(collection) {
  try {
    const path = new URL(collection.url).pathname;
    return path.endsWith("/") ? path : path + "/";
  } catch (e) {
    return "/";
  }
}

function postURL(collection, slug) {
  try {
    return new URL(basePath(collection) + (slug || ""), collection.url).href;
  } catch (e) {
    return undefined;
  }
}

// The post has no title, so the build takes one from its file's name: its
// first few words, without links, rather than its slug (which Write.as makes
// from the whole first line) or its id
function nameOf(body, fallback) {
  const words = body
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  return words ? words.slice(0, NAME_WORDS).join(" ") : fallback;
}

// A post written as "# Title" on its first line, with no title of its own
function splitTitle(post) {
  let title = text(post.title);
  let body = typeof post.body === "string" ? post.body : "";
  if (!title) {
    // A heading on the first line that has words, not a comment in an
    // indented code block
    const match = /^(?:[ \t]*\n)*[ ]{0,3}#[ \t]+([^\n]+)\n*/.exec(body);
    if (match) {
      title = match[1].replace(/\s+#+\s*$/, "").trim();
      body = body.slice(match[0].length);
    }
  }
  return { title, body };
}

function entry(post, collection) {
  if (!post || typeof post !== "object" || !post.id) return null;
  const { title, body } = splitTitle(post);
  const html = markdownToHTML(body, { breaks: true });
  if (!title && !html.trim()) return null;

  const slug = text(post.slug);
  const created = time(post.created);
  const updated = time(post.updated) || created;
  const tags = Array.isArray(post.tags)
    ? [...new Set(post.tags.map(text).filter(Boolean))]
    : [];

  return {
    title,
    // Where the post was published, which its relative links are relative to
    url: collection ? postURL(collection, slug) : undefined,
    slug: title ? undefined : nameOf(body, slug || String(post.id)),
    html,
    // A post in no blog was never published there
    draft: !collection,
    page: false,
    // The address the post has on its site, which a later import of a newer
    // export finds to skip the posts that are already there
    permalink: collection
      ? slug && basePath(collection) + slug
      : "/" + String(post.id),
    tags,
    dateStamp: created,
    created,
    updated,
    metadata: {},
  };
}

// The posts in the export: each blog's, then the ones in no blog
function entries(json) {
  const result = [];
  const add = (post, collection) => {
    const one = entry(post, collection);
    if (one) result.push(one);
  };

  for (const collection of Array.isArray(json.collections)
    ? json.collections
    : [])
    if (collection && Array.isArray(collection.posts))
      for (const post of collection.posts) add(post, collection);

  if (Array.isArray(json.posts)) for (const post of json.posts) add(post);

  return result;
}

// Whether the JSON is a WriteFreely export at all
function isExport(json) {
  return (
    !!json &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    (Array.isArray(json.collections) || Array.isArray(json.posts))
  );
}

module.exports = { entries, entry, isExport, nameOf, splitTitle };
