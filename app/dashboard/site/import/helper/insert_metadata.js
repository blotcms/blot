const capitalize = require("../../../../helper/capitalize");
const moment = require("moment");

// One line, whatever an export put in it: a line break in a tag or a title
// would otherwise start a metadata line of its own ("Draft: yes")
function one(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

function hasKey(metadata, name) {
  return (
    !!metadata &&
    Object.keys(metadata).some((key) => key.trim().toLowerCase() === name)
  );
}

module.exports = async function insert_metadata(post) {
  const lines = [];
  const content = post.content;

  // Since we encode the post's date in the file's path, no need to do datestamp here?
  // MMMM Do, YYYY hh:mm
  if (post.dateStamp)
    lines.push("Date: " + moment(post.dateStamp).format("YYYY-MM-DD"));

  if (post.tags && post.tags.length)
    lines.push("Tags: " + post.tags.map(one).join(", "));

  if (post.permalink) lines.push("Link: " + one(post.permalink));

  // Only a file in Pages/ at the root of a folder is a page by its path
  // (isPage in build/prepare), so a page put anywhere else, such as a
  // folder an import is added to, needs saying so
  if (post.page && !hasKey(post.metadata, "page")) lines.push("Page: yes");

  if (post.summary) lines.push("Summary: " + one(post.summary));

  if (post.metadata)
    for (const key in post.metadata)
      lines.push(capitalize(one(key)) + ": " + one(post.metadata[key]));

  if (post.title) {
    lines.push(""); // leave a blank line between metadata and title
    lines.push("# " + one(post.title));
  }

  post.content = lines.join("\n") + "\n\n" + content;

  return post;
};
