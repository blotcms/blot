const fs = require("fs-extra");
const importEntries = require("dashboard/site/import/helper/import_entries");
const parse = require("./parse");

// Options: { siteURL } — the Ghost site's address (parse.parseSiteURL), which
// replaces the export's __GHOST_URL__ placeholders
async function main(sourceFile, outputDirectory, status, options = {}) {
  await fs.emptyDir(outputDirectory);
  status("Reading Ghost export");

  let json;
  try {
    json = JSON.parse(await fs.readFile(sourceFile, "utf8"));
  } catch (e) {
    throw new Error(
      "This file isn't valid JSON. Upload the .json file Ghost exported.",
      { cause: e }
    );
  }

  if (!options.siteURL && parse.needsSiteURL(json))
    throw new Error(
      "This export links to images on your Ghost site. Enter its address and try again."
    );

  const entries = parse(json, options.siteURL);

  if (!entries.length)
    throw new Error("No posts or pages found in this Ghost export.");

  return importEntries(entries, outputDirectory, status, { audio: true });
}

module.exports = main;
module.exports.parse = parse;
