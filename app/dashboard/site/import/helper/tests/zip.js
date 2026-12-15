// Writes a zip of { name: contents } for an importer's specs
module.exports = function zip(path, files) {
  const archiver = require("archiver");
  const fs = require("fs-extra");
  return new Promise((resolve, reject) => {
    const archive = archiver("zip");
    const output = fs.createWriteStream(path);
    output.on("close", resolve);
    archive.on("error", reject);
    archive.pipe(output);
    for (const [name, contents] of Object.entries(files))
      archive.append(contents, { name });
    archive.finalize();
  });
};
