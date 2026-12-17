const lifecycle = require("../lifecycle");

// Writes a list of entries a source has read into the import's output: each
// one's path, its PDFs, images and audio downloaded beside it, its HTML as
// Markdown with its metadata on top. An entry is
//
//   { title, html, dateStamp, created, updated, tags, permalink, summary,
//     metadata, draft, page, slug, images }
//
// images (optional) are files from the export itself: see local_images.js.
//
// prepare(entry), if given, runs first for each entry (a source's own pass
// over its HTML in the sandbox) and may return null to skip it. One entry
// that fails to convert doesn't stop the import: it is skipped and counted,
// and the import fails only when none of them could be written.
module.exports = async function importEntries(
  entries,
  outputDirectory,
  status,
  { audio = false, prepare, afterImages } = {}
) {
  // Required here so a spec can spy on the helpers through this module
  const helper = require("./index");
  const determinePath = helper.determine_path(outputDirectory);
  const write = helper.write.createWriter();
  const failures = [];
  let skipped = 0;

  for (let index = 0; index < entries.length; index++) {
    lifecycle.check();
    const entry = entries[index];
    status(
      `(${index + 1}/${entries.length}) Processing ${entry.title || entry.slug || "untitled"}`
    );

    try {
      const prepared = prepare ? await prepare(entry) : entry;
      if (!prepared) {
        skipped++;
        continue;
      }
      lifecycle.check();
      let result = await determinePath(prepared);
      lifecycle.check();
      // Images the source took from its archive, re-encoded in the sandbox
      result = await helper.local_images(result);
      if (afterImages) result = afterImages(result);
      if (!result) {
        skipped++;
        continue;
      }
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

  const imported = entries.length - failures.length - skipped;
  if (entries.length && !imported)
    throw new Error(
      failures.length
        ? "None of the posts could be imported"
        : "No posts with any writing found"
    );

  return { imported, failures };
};
