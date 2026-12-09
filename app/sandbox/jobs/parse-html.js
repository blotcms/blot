// Parses HTML that came from a remote source (a post the importer read from
// an Are.na block or an export) in the jail, so Node never does. The input is
// the HTML as UTF-8; args.op names one fixed operation (./html.js):
//
//   scan      { op, kind } kind is "images", "pdfs" or "audio". meta.urls is the
//             http(s) URLs of that kind in the post, each once, and outputs[0]
//             the HTML as the parser writes it back.
//   rewrite   { op, kind, replacements: [[url, name], ...] } outputs[0] is the
//             HTML with each URL changed to its name.
//   markdown  { op } outputs[0] is the HTML as Markdown.
//   resolve   { op, base } outputs[0] is the HTML with its relative links and
//             media made absolute against base, an http(s) URL.
//   feed      { op } the input is an RSS, Atom or JSON feed (./feed.js), and
//             outputs[0] is what it holds as JSON: { title, site, entries }.
//   read      { op, document } document names a page an export holds for one
//             post ("medium-post", "linkedin-article"). meta.fields is what it found (plain,
//             capped strings) and outputs[0] the post's body as HTML.
//
// Markup that is too large, has too many tags or is nested too deeply is
// `meta.error`, not a failure of the job.

const html = require("./html");
const feed = require("./feed");

const OPS = ["scan", "rewrite", "markdown", "read", "resolve", "feed"];

async function run(args, input) {
  args = args && typeof args === "object" ? args : {};
  if (!OPS.includes(args.op))
    return { meta: { error: "unknown operation" }, outputs: [] };

  try {
    const text = input.toString("utf8");

    if (args.op === "scan") {
      const { urls, html: normalized } = html.scan(args.kind, text);
      return { meta: { urls }, outputs: [Buffer.from(normalized)] };
    }
    if (args.op === "rewrite") {
      return {
        meta: {},
        outputs: [
          Buffer.from(html.rewrite(args.kind, text, args.replacements)),
        ],
      };
    }
    if (args.op === "feed") {
      const parsed = await feed.parse(text);
      return { meta: {}, outputs: [Buffer.from(JSON.stringify(parsed))] };
    }
    if (args.op === "resolve") {
      return {
        meta: {},
        outputs: [Buffer.from(html.resolve(text, args.base))],
      };
    }
    if (args.op === "read") {
      const { fields, html: body } = html.read(args.document, text);
      return { meta: { fields }, outputs: [Buffer.from(body)] };
    }
    return { meta: {}, outputs: [Buffer.from(html.markdown(text))] };
  } catch (err) {
    if (err instanceof html.MarkupError || err instanceof feed.FeedError)
      return { meta: { error: err.message }, outputs: [] };
    throw err;
  }
}

module.exports = { run, OPS };
