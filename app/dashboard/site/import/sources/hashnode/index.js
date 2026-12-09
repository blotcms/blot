const fs = require("fs-extra");
const markdownHTML = require("dashboard/site/import/helper/markdown_html");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// Hashnode's export (Blog dashboard → Export) is one JSON file,
//
//   { posts: [{ title, slug, dateAdded, brief, subtitle, coverImage,
//               contentMarkdown, content, tags, isActive, ... }] }
//
// contentMarkdown is what the author wrote and content its HTML (older
// exports have only the HTML). dateAdded is the day the post was published.
// brief is an excerpt Hashnode makes of the opening and subtitle the one the
// author wrote. tags are tag names in some exports and Hashnode's own ids in
// others, which mean nothing outside Hashnode and are left out. Hashnode
// writes a few things Markdown doesn't have, which are tidied before the
// Markdown is converted: `![alt](url align="center")`, `![alt](url =300x)`
// and `%[https://...]` embeds.

const INVALID =
  "This doesn't look like a Hashnode export. Upload the .json file from your blog's Export page.";

function postsOf(json) {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.posts)) return json.posts;
  if (json && json.data && Array.isArray(json.data.posts))
    return json.data.posts;
  throw new Error(INVALID);
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function first(...values) {
  for (const value of values) if (text(value)) return text(value);
  return "";
}

function time(value) {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

// Tag names, without the ids some exports hold in their place
function tagList(tags) {
  if (!Array.isArray(tags)) return [];
  return [
    ...new Set(
      tags
        .map((tag) =>
          typeof tag === "string"
            ? tag
            : first(tag && tag.name, tag && tag.slug)
        )
        .map((tag) => tag.replace(/^#/, "").trim())
        .filter((tag) => tag && !/^[0-9a-f]{24}$/i.test(tag))
    ),
  ];
}

function cover(post) {
  const image = post.coverImage;
  const url = first(image && typeof image === "object" ? image.url : image);
  return /^https?:\/\/\S+$/i.test(url) ? url : "";
}

// Hashnode's additions to Markdown, written as Markdown pandoc reads. Code
// (fenced blocks and `inline` spans) holds examples, kept as written.
function tidy(markdown) {
  let fence = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (
          marker &&
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length
        )
          fence = null;
        return line;
      }
      if (marker) {
        fence = marker[1];
        return line;
      }
      return line
        .split(/(`[^`]*`)/)
        .map((part, index) => (index % 2 ? part : tidyText(part)))
        .join("");
    })
    .join("\n");
}

function tidyText(text) {
  return text
    .replace(/^[ \t]*%\[\s*(https?:\/\/[^\]\s]+)\s*\][ \t]*$/gm, "\n$1\n")
    .replace(/(!\[[^\]]*\]\(\s*(?:<[^>]+>|[^)\s]+))\s+align="[^"]*"/g, "$1")
    .replace(/(!\[[^\]]*\]\(\s*(?:<[^>]+>|[^)\s]+))\s+=\d*x\d*/g, "$1");
}

async function toEntry(post) {
  const title = text(post.title);
  const slug = text(post.slug);
  const markdown = first(
    post.contentMarkdown,
    post.content && post.content.markdown
  );

  let html;
  if (markdown) html = await markdownHTML(tidy(markdown));
  else html = first(typeof post.content === "string" ? post.content : "");
  if (!html.trim()) return null;

  const created = time(post.createdAt);
  const date =
    time(post.dateAdded) || time(post.publishedAt) || created || undefined;
  const image = cover(post);

  return {
    title,
    slug: title ? undefined : slug,
    html,
    page: false,
    draft: post.isActive === false || post.draft === true,
    permalink: slug ? "/" + slug : undefined,
    summary: first(post.subtitle, post.brief),
    tags: tagList(post.tags),
    dateStamp: date,
    created: created || date,
    updated: time(post.dateUpdated) || time(post.updatedAt) || date,
    metadata: image ? { thumbnail: image } : {},
  };
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Hashnode export");

  let posts;
  try {
    posts = postsOf(JSON.parse(await fs.readFile(sourceFile, "utf8")));
  } catch (error) {
    if (error.message === INVALID) throw error;
    throw new Error(
      "This file isn't valid JSON. Upload the .json file Hashnode exported.",
      { cause: error }
    );
  }
  posts = posts.filter((post) => post && typeof post === "object");

  const entries = [];
  for (let index = 0; index < posts.length; index++) {
    lifecycle.check();
    status(`Reading post ${index + 1} of ${posts.length}`);
    try {
      const entry = await toEntry(posts[index]);
      if (entry) entries.push(entry);
    } catch (error) {
      if (lifecycle.current() && lifecycle.current().signal.aborted)
        throw error;
      console.error("Import: skipped", posts[index].title, error.message);
    }
  }

  if (!entries.length)
    throw new Error("No posts found in this Hashnode export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.tidy = tidy;
module.exports.tagList = tagList;
