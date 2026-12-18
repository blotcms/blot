const folder = require("../../../../storage/folder");

// A symlink is not listed (storage/folder never follows one); a directory has
// no size. modified is when Blot last wrote the entry (ms). A file also has
// its SHA-1 from the index, and a flagged file its flags and placeholder, as
// list gives them.
const localreaddir = async (blogID, dir) => {
  const contents = await folder.listAll(blogID, dir);

  return contents.map(({ name, isDirectory, size, modified, ...rest }) => {
    if (isDirectory) return { name, isDirectory, size: undefined, modified };
    const item = { name, isDirectory, size, modified };
    for (const key of ["sha1", "flags", "placeholder"])
      if (rest[key] !== undefined) item[key] = rest[key];
    return item;
  });
};

module.exports = localreaddir;
