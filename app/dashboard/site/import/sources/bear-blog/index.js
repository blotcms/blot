const fs = require("fs-extra");
const importEntries = require("dashboard/site/import/helper/import_entries");
const { rows, entry } = require("./parse");

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Bear Blog export");

  const entries = rows(await fs.readFile(sourceFile, "utf8"))
    .map(entry)
    .filter(Boolean);

  if (!entries.length)
    throw new Error("No posts or pages found in this Bear Blog export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
