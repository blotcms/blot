const { Marked } = require("marked");

// A post's Markdown from an export (Write.as, Bear Blog) as HTML, for the rest
// of the import to take as it takes any post: its images are downloaded, and
// helper/convert_to_markdown.js turns it back into Markdown beside them, with
// the images' new names. Raw HTML in the Markdown stays as written and is only
// ever parsed in the sandbox (helper/html_assets.js), never here.
//
// breaks: a single line break in the text is a line break in the post (as
// Write.as shows it) and not a space, which Markdown's own rule would make it.
module.exports = function markdownToHTML(text, { breaks = false } = {}) {
  return new Marked({ gfm: true, breaks, async: false }).parse(
    String(text || "").replace(/\r\n?/g, "\n")
  );
};
