// Plain text from an export (an Instagram caption, a tweet) as HTML whose
// Markdown, once helper/convert_to_markdown.js has turned it back into text,
// still reads as the same plain text. The Markdown converter doesn't escape
// anything (markdownService in app/sandbox/jobs/html.js), so the characters
// Markdown or HTML would act on are escaped here with a backslash: "Save
// *everything*" stays as written rather than becoming emphasis, and a literal
// "<b>" stays visible. An underscore inside a word (@ada_lovelace) means
// nothing to Markdown and is left alone.
module.exports = function plainText(text) {
  return String(text)
    .replace(/[\\`*[\]<>]/g, "\\$&")
    .replace(/(^|[^\p{L}\p{N}])_|_(?=$|[^\p{L}\p{N}_])/gu, (match, before) =>
      before === undefined ? "\\_" : before + "\\_"
    )
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
};
