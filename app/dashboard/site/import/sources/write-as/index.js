const fs = require("fs-extra");
const importEntries = require("dashboard/site/import/helper/import_entries");
const parse = require("./parse");

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Write.as export");

  let json;
  try {
    json = JSON.parse(await fs.readFile(sourceFile, "utf8"));
  } catch (e) {
    throw new Error(
      "This file isn't valid JSON. Upload the .json file Write.as or WriteFreely exported.",
      { cause: e }
    );
  }

  if (!parse.isExport(json))
    throw new Error(
      "This doesn't look like a Write.as or WriteFreely export. Upload the JSON file from the export page's User + Blogs + Posts row."
    );

  const entries = parse.entries(json);
  if (!entries.length)
    throw new Error("No posts found in this Write.as or WriteFreely export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.parse = parse;
