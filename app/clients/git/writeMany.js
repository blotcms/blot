const debug = require("debug")("blot:clients:git:writeMany");
const repo = require("./repo");
const shouldIgnoreFile = require("clients/util/shouldIgnoreFile");

// Writes many files to the user's blog folder as one commit (an import, say).
// files is [{ path, sourcePath }]: each file's path in the blog folder and the
// file on disk to read it from, which stays the caller's. Nothing is held in
// memory: the files are streamed into the folder and into the commit.
//
// A path the client ignores refuses the whole call, before anything is
// touched, as write does for one file. options.message, if given, is the
// commit's message.
async function writeMany(blogID, files, options = {}) {
  debug("Blog:", blogID, "Writing", files.length, "files");

  for (const file of files) {
    if (shouldIgnoreFile(file.path)) {
      throw new Error(`Cannot write ignored file: ${file.path}`);
    }
  }

  await repo.commitMany(blogID, files, { message: options.message });
}

module.exports = writeMany;
