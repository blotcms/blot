const fs = require("fs-extra");
const readZip = require("dashboard/site/import/helper/read_zip");
const importEntries = require("dashboard/site/import/helper/import_entries");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
const lifecycle = require("dashboard/site/import/lifecycle");
const { POSTS_CSV, rows, entry } = require("./parse");

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Substack export");

  const index = await readZip(sourceFile, { only: [POSTS_CSV] });
  if (!index.has(POSTS_CSV))
    throw new Error(
      "This zip has no posts.csv. Upload the .zip file Substack exported, without unzipping it."
    );

  const posts = rows(index.get(POSTS_CSV).toString("utf8"));
  const bodies = await readZip(sourceFile, {
    only: posts.map((row) => row.file),
  });

  // A row without a body (a discussion thread, a post deleted since) is
  // skipped. Substack's widgets come out of each body in the sandbox.
  const entries = [];
  const found = posts.filter((row) => bodies.has(row.file));
  for (let index = 0; index < found.length; index++) {
    lifecycle.check();
    status(`Reading post ${index + 1} of ${found.length}`);
    const { html } = await htmlAssets.read(
      "substack-post",
      bodies.get(found[index].file).toString("utf8")
    );
    if (html.trim()) entries.push(entry(found[index], html));
  }

  if (!entries.length)
    throw new Error("No posts found in this Substack export.");

  return importEntries(entries, outputDirectory, status, { audio: true });
}

module.exports = main;
