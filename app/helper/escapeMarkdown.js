// Text typed by someone, such as a site's title, put into an email written in
// Markdown (helper/email): every character Markdown could read as a link,
// emphasis or HTML is escaped, so it shows as typed. Colons, slashes and at
// signs too, or GFM would still turn a bare URL or address into a link. Use
// it with {{{triple}}} braces: Mustache's own escaping would show as typed.
module.exports = function escapeMarkdown(text) {
  return String(text == null ? "" : text).replace(
    /[\\`*_{}[\]()#+\-.!<>|~:/@]/g,
    "\\$&"
  );
};
