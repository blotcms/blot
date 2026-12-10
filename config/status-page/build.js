// Builds the status page into a directory, ready to upload to Bunny:
//
//   node config/status-page/build.js <output directory> [incidents directory]
//
// It copies index.html with the updown.io read-only key from
// UPDOWN_READONLY_KEY (left as a placeholder when unset), with a noindex
// tag when STATUS_PAGE_NOINDEX is set, and turns the
// Markdown reports in incidents/ into incidents.json. See README.md.

const fs = require("fs/promises");
const path = require("path");
const { marked } = require("marked");

const SOURCE = __dirname;
const SERVICES = ["Sites", "Dashboard", "CDN"];

// The fields at the top of a report, between two --- lines
function parse(file, text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) throw new Error(file + ": missing the --- fields at the top");

  const fields = {};
  for (const line of match[1].split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error(file + ": can't read the line " + line);
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }

  if (!fields.title) throw new Error(file + ": no title");

  const time = (name) => {
    if (!fields[name]) return null;
    const date = new Date(fields[name]);
    if (isNaN(date)) throw new Error(file + ": can't read " + name);
    return date.toISOString();
  };

  const started = time("started");
  if (!started) throw new Error(file + ": no started time");

  const services = (fields.services || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const service of services) {
    if (!SERVICES.includes(service))
      throw new Error(
        file + ": unknown service " + service + ", use " + SERVICES.join(", ")
      );
  }

  return {
    id: path.basename(file, ".md"),
    title: fields.title,
    started,
    ended: time("ended"),
    services,
    html: marked.parse(match[2].trim()),
  };
}

async function build(output, incidentsDirectory) {
  await fs.mkdir(output, { recursive: true });

  const names = (await fs.readdir(incidentsDirectory)).filter((name) =>
    name.endsWith(".md")
  );

  const incidents = [];
  for (const name of names) {
    const text = await fs.readFile(path.join(incidentsDirectory, name), "utf8");
    incidents.push(parse(name, text));
  }

  incidents.sort((a, b) => b.started.localeCompare(a.started));

  await fs.writeFile(
    path.join(output, "incidents.json"),
    JSON.stringify(incidents, null, 2)
  );

  let page = await fs.readFile(path.join(SOURCE, "index.html"), "utf8");
  if (process.env.UPDOWN_READONLY_KEY)
    page = page.replace(
      "__UPDOWN_READONLY_KEY__",
      process.env.UPDOWN_READONLY_KEY
    );
  // Keeps a trial copy of the page out of search engines
  if (process.env.STATUS_PAGE_NOINDEX)
    page = page.replace(
      "<!-- robots -->",
      '<meta name="robots" content="noindex" />'
    );
  await fs.writeFile(path.join(output, "index.html"), page);

  console.log("Built the status page with", incidents.length, "reports");
}

if (require.main === module) {
  const output = process.argv[2];
  if (!output) {
    console.error("Usage: node config/status-page/build.js <output directory>");
    process.exit(1);
  }
  const incidents = process.argv[3] || path.join(SOURCE, "incidents");
  build(path.resolve(output), path.resolve(incidents)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = build;
