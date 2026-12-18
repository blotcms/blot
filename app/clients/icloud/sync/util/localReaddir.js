const folder = require("../../../../storage/folder");

// A symlink is not listed (storage/folder never follows one); a directory has
// no size. modified is when Blot last wrote the file (ms), and a file's
// SHA-1, flags and placeholder come from the index, as list gives them.
const localreaddir = async (blogID, dir) => {
  const contents = await folder.listAll(blogID, dir);

  return contents.map(
    ({ name, isDirectory, size, modified, sha1, flags, placeholder }) =>
      isDirectory
        ? { name, isDirectory, size: undefined, modified }
        : { name, isDirectory, size, modified, sha1, flags, placeholder }
  );
};

module.exports = localreaddir;
