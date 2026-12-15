const fs = require("fs-extra");
const importEntries = require("dashboard/site/import/helper/import_entries");
const readZip = require("dashboard/site/import/helper/read_zip");
const parse = require("./parse");

// A Buttondown export: the zip of a CSV and a Markdown file per email, or the
// CSV or JSON on its own when the bodies are in it. The images in an email
// are on Buttondown's servers and are downloaded like any other post's.
async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Buttondown export");

  // The upload's temporary file has no extension, so a zip is told by its
  // first bytes, and a file that isn't one is read as the CSV, or as JSON when
  // it starts like JSON
  const data = await fs.readFile(sourceFile);
  let files;
  if (data.subarray(0, 2).toString("latin1") === "PK")
    files = await readZip(sourceFile);
  else {
    const text = data.toString("utf8");
    const json = /^\uFEFF?\s*[[{]/.test(text);
    files = new Map([[json ? "emails.json" : "emails.csv", text]]);
  }

  const entries = parse.entries(files);
  if (!entries.length)
    throw new Error("No emails found in this Buttondown export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.parse = parse;
