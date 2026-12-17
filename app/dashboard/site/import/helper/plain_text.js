// Plain text from an export (an Instagram caption, a tweet) as HTML whose
// Markdown, once helper/convert_to_markdown.js has turned it back into text,
// still reads as the same plain text. The Markdown converter doesn't escape
// anything (markdownService in app/sandbox/jobs/html.js), so the characters
// Markdown or HTML would act on are escaped here with a backslash: "Save
// *everything*" stays as written rather than becoming emphasis, and a literal
// "<b>" stays visible. So are a line's opening "#", "- ", "+ " or "1. ", which
// would make it a heading or a list ("#tag" is no heading and stays). An underscore
// is escaped only where it could open or close emphasis: one inside a word
// (@ada_lovelace) or without a partner in the same paragraph (@_ada, x_) means
// nothing to Markdown and is left alone, so "_hi_" is the only kind that
// reads with backslashes.
const ALNUM = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

// A paragraph with its underscores escaped where an opening one has a closing
// one after it, or a closing one an opening one before it
function escapeUnderscores(paragraph) {
  const opens = [];
  const closes = [];

  for (let i = 0; i < paragraph.length; i++) {
    if (paragraph[i] !== "_") continue;
    const before = i ? paragraph[i - 1] : "";
    const after = paragraph[i + 1] || "";
    if ((!before || !ALNUM.test(before)) && after && !SPACE.test(after))
      opens.push(i);
    if (before && !SPACE.test(before) && (!after || !ALNUM.test(after)))
      closes.push(i);
  }

  const escape = new Set();
  const first = opens.length ? opens[0] : Infinity;
  const last = closes.length ? closes[closes.length - 1] : -1;
  for (const i of opens) if (i < last) escape.add(i);
  for (const i of closes) if (i > first) escape.add(i);

  // By UTF-16 index, as the scan above counted, so an emoji before an
  // underscore doesn't shift which character is escaped
  let out = "";
  for (let i = 0; i < paragraph.length; i++)
    out += escape.has(i) ? "\\_" : paragraph[i];
  return out;
}

module.exports = function plainText(text) {
  return String(text)
    .replace(/[\\`*[\]<>]/g, "\\$&")
    .replace(/^(\s*)(#+(?=\s|$)|[-+](?=\s))/gm, "$1\\$2")
    .replace(/^(\s*\d+)([.)])(?=\s)/gm, "$1\\$2")
    .split(/(\n\s*\n)/)
    .map(escapeUnderscores)
    .join("")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
};
