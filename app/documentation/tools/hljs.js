const highlight = require("highlight.js");

// Language class names we recognise on <pre> (maps to hljs language ids)
const LANGUAGE_CLASSES = [
  "html",
  "xml",
  "javascript",
  "js",
  "json",
  "css",
  "markdown",
  "md",
  "yaml",
  "yml",
  "bash",
  "shell",
  "sh",
  "mustache",
  "handlebars",
  "text",
  "plaintext",
];

// Recognised, so they're framed like the rest, but not coloured
const PLAIN = ["markdown"];

function getLanguageFromClass(classAttr) {
  if (!classAttr || typeof classAttr !== "string") return null;
  const classes = classAttr.trim().split(/\s+/);
  for (const c of classes) {
    const lower = c.toLowerCase();
    if (LANGUAGE_CLASSES.includes(lower)) {
      // hljs uses "xml" not "html" for generic markup; "html" is valid
      if (lower === "md") return "markdown";
      if (lower === "yml") return "yaml";
      if (lower === "text") return "plaintext";
      return lower;
    }
  }
  return null;
}

module.exports = function ($) {
  $("pre").each(function () {
    const $pre = $(this);
    const $code = $pre.children("code").first();
    if (!$code.length) return;

    const lang = getLanguageFromClass($pre.attr("class"));
    if (!lang) return;

    // Markdown samples stay plain: colouring them hides what they show. The
    // class keeps the block's frame (css/hljs.css)
    if (PLAIN.includes(lang)) {
      $code.addClass("hljs");
      return;
    }

    let code = $code.html();
    // Unescape entities that may have been encoded by cheerio/HTML
    code = code
      .split("&quot;")
      .join('"')
      .split("&lt;")
      .join("<")
      .split("&gt;")
      .join(">")
      .split("&amp;")
      .join("&");

    let highlighted;
    try {
      highlighted = highlight.highlight(lang, code).value;
    } catch (e) {
      return; // leave block as-is if language not supported or highlight fails
    }

    $code.addClass("hljs").html(highlighted);
  });
};
