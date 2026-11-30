const lifecycle = require("../lifecycle");

// Writes a list of entries a source has read into the import's output: each
// one's path, its PDFs, images and audio downloaded beside it, its HTML as
// Markdown with its metadata on top. An entry is
//
//   { title, html, dateStamp, created, updated, tags, permalink, summary,
//     metadata, draft, page, slug }
//
// One entry that fails to convert doesn't stop the import: it is skipped and
// counted, and the import fails only when none of them could be written.
module.exports = async function importEntries(
  entries,
  outputDirectory,
  status,
  { audio = false } = {}
) {
  // Required here so a spec can spy on the helpers through this module
  const helper = require("./index");
  const determinePath = helper.determine_path(outputDirectory);
  const write = helper.write.createWriter();
  const failures = [];

  for (let index = 0; index < entries.length; index++) {
    lifecycle.check();
    const entry = entries[index];
    status(
      `(${index + 1}/${entries.length}) Processing ${entry.title || entry.slug || "untitled"}`
    );

    try {
      let result = await determinePath(entry);
      lifecycle.check();
      if (audio) result = await require("./download_audio")(result);
      lifecycle.check();
      result = await helper.download_pdfs(result);
      lifecycle.check();
      result = await helper.download_images(result);
      lifecycle.check();
      result = await helper.convert_to_markdown(result);
      lifecycle.check();
      result = await helper.insert_metadata(result);
      lifecycle.check();
      await write(result);
    } catch (error) {
      const current = lifecycle.current();
      if (current && current.signal.aborted) throw error;
      console.error("Import: skipped", entry.title, error.message);
      failures.push(entry.title || "untitled");
    }
  }

  if (entries.length && failures.length === entries.length)
    throw new Error("None of the posts could be imported");

  return { imported: entries.length - failures.length, failures };
};
