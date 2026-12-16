// The importer's parsing of a post's HTML, which is done in the sandbox's
// parse-html job (app/sandbox/jobs/html.js), not in Node: a post's HTML comes
// from a remote source (an Are.na block) or from an export, and the importer
// used to hand it to cheerio and turndown itself. What comes back is plain
// data: the URLs to download, HTML the parser wrote, Markdown.
//
//   const { urls, html } = await htmlAssets.scan("images", post.html);
//   post.html = await htmlAssets.rewrite("images", post.html, [[url, name]]);
//   post.content = await htmlAssets.markdown(post.html);
//
// kind is "images", "pdfs" or "audio". Markup the job refuses (too large, too
// many tags, nested too deeply) rejects with an Error whose message says so, and
// the stage fails the post, as any bad post does.

const sandbox = require("../../../../sandbox");
const lifecycle = require("../lifecycle");

async function run(args, html) {
  lifecycle.check();
  if (typeof html !== "string") throw new Error("The post has no HTML");

  const { meta, outputs } = await sandbox.run(
    "parse-html",
    args,
    Buffer.from(html)
  );
  lifecycle.check();

  if (!meta || typeof meta !== "object")
    throw new Error("parse-html: invalid answer");
  if (meta.error)
    throw new Error(
      "Could not read the post's HTML: " + String(meta.error).slice(0, 100)
    );
  if (outputs.length !== 1) throw new Error("parse-html: invalid answer");
  return { meta, output: outputs[0].toString("utf8") };
}

// The http(s) URLs of one kind in the post, each once, and the HTML as the
// parser writes it back
async function scan(kind, html) {
  const { meta, output } = await run({ op: "scan", kind }, html);
  if (
    !Array.isArray(meta.urls) ||
    !meta.urls.every((url) => typeof url === "string")
  ) {
    throw new Error("parse-html: invalid answer");
  }
  return { urls: meta.urls, html: output };
}

// The post's HTML with each [url, name] pair applied
async function rewrite(kind, html, replacements) {
  return (await run({ op: "rewrite", kind, replacements }, html)).output;
}

async function markdown(html) {
  return (await run({ op: "markdown" }, html)).output;
}

// The fields and body of a post in an export's own page, by the name of the
// sandbox's reader for it (app/sandbox/jobs/html.js: "medium-post")
async function read(document, html) {
  const { meta, output } = await run({ op: "read", document }, html);
  if (!meta.fields || typeof meta.fields !== "object")
    throw new Error("parse-html: invalid answer");
  return { fields: meta.fields, html: output };
}

// The post's HTML with its relative links and media made absolute against
// base, the post's own address
async function resolve(html, base) {
  return (await run({ op: "resolve", base }, html)).output;
}

// What an RSS, Atom or JSON feed holds, read in the sandbox
// (app/sandbox/jobs/feed.js): { title, site, entries }. A source that isn't a
// feed rejects with an Error that says so.
async function feed(source) {
  lifecycle.check();
  let reply;
  try {
    reply = await sandbox.run(
      "parse-html",
      { op: "feed" },
      Buffer.from(source)
    );
  } catch (err) {
    if (
      /^SANDBOX_(INPUT_TOO_LARGE|OUTPUT_TOO_LARGE|KILLED|FAILED)$/.test(
        err.code
      )
    )
      throw new Error("This feed is too large to import.", { cause: err });
    throw err;
  }
  lifecycle.check();
  const { meta, outputs } = reply;
  if (!meta || typeof meta !== "object")
    throw new Error("parse-html: invalid answer");
  if (meta.error) throw new Error(String(meta.error).slice(0, 200));
  if (outputs.length !== 1) throw new Error("parse-html: invalid answer");
  const parsed = JSON.parse(outputs[0].toString("utf8"));
  if (!parsed || !Array.isArray(parsed.entries))
    throw new Error("parse-html: invalid answer");
  return parsed;
}

module.exports = { scan, rewrite, markdown, read, resolve, feed };
