const pandoc = require("build/converters/pandoc");
const lifecycle = require("../lifecycle");

// A post an export holds as Markdown (DEV, Hashnode) as the HTML the other
// stages of the import work on (its images are downloaded, then it is turned
// back into Markdown). The conversion is the one a site's own Markdown files
// get (build/converters/markdown), done by pandoc in the sandbox, so the
// post's text is only ever read there. Rejects with an Error if pandoc can't
// convert it, which fails that post only.
module.exports = async function markdownHTML(text) {
  lifecycle.check();
  const { html } = await pandoc(
    { from: "markdown", katex: false, callouts: false },
    Buffer.from(String(text), "utf8")
  );
  lifecycle.check();
  return html;
};
