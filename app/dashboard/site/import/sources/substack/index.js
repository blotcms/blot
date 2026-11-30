const fs = require("fs-extra");
const readZip = require("dashboard/site/import/helper/read_zip");
const importEntries = require("dashboard/site/import/helper/import_entries");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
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
  const entries = posts
    .filter((row) => bodies.has(row.file))
    .map((row) => entry(row, bodies.get(row.file).toString("utf8")));

  if (!entries.length)
    throw new Error("No posts found in this Substack export.");

  return importEntries(entries, outputDirectory, status, {
    audio: true,
    prepare: async (post) => {
      const { html } = await htmlAssets.read("substack-post", post.html);
      return html.trim() ? Object.assign(post, { html }) : null;
    },
  });
}

module.exports = main;
