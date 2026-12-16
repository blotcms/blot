// The one way Blot's own code changes a blog's folder.
//
// When Blot itself writes or removes a file in a blog's folder (a template,
// a preview file, a file uploaded in the dashboard), the change must go
// through the blog's sync client, so the provider (Dropbox, Google Drive,
// iCloud, Git) and the client's own records see it. Every client's write and
// remove also change Blot's copy of the folder, so there is no need to touch
// storage/folder as well.
//
// A blog with no client (or one whose client is not available here) has no
// provider to tell, so its folder is changed directly through storage/folder.
//
// Pass either a blog ID or an already-loaded blog, which saves a lookup.
// Contents are a string or Buffer. Reads do not go through here: read the
// folder with storage/folder.
//
// writeMany(blog, files) writes many files from disk, files being
// [{ path, sourcePath }]. A client with a writeMany of its own (Git) takes
// them all as one change: one commit. Every other client, and a blog with no
// client, is given them one at a time, in order, as writeFrom would. Either
// way a failure stops the rest, and what was written before it stays.
// writesAtOnce(blog) says, for a loaded blog, whether its files would go as
// one change, so a caller can choose to wrap them in one sync.
//
// scripts/tests/ci/check-folder-access.js fails if other code calls the
// mutating methods of storage/folder directly.

// Required lazily: clients load models/blog, which loads clients, and tests
// swap these modules out.
const getBlog = (id) => require("../models/blog").get({ id });

async function resolve(blog) {
  if (blog && typeof blog === "object") {
    if (!blog.id) throw new Error("Blog has no id");
    return blog;
  }

  const loaded = await getBlog(blog);
  if (!loaded) throw new Error("No blog with ID " + blog);
  return loaded;
}

function clientFor(blog) {
  return (blog.client && require(".")[blog.client]) || null;
}

async function write(blog, path, contents) {
  blog = await resolve(blog);
  const client = clientFor(blog);

  if (!client)
    await require("../storage/folder").write(blog.id, path, contents);
  else await client.write(blog.id, path, contents);
}

// Like write, from a file on disk. A blog with no client has the file copied
// straight in, which never holds it in memory; a client is handed the
// contents, so it is read into a Buffer. The source stays the caller's.
async function writeFrom(blog, path, sourcePath) {
  blog = await resolve(blog);
  const client = clientFor(blog);

  if (!client) {
    await require("../storage/folder").writeFrom(blog.id, path, sourcePath);
    return;
  }

  const contents = await require("fs-extra").readFile(sourcePath);
  await client.write(blog.id, path, contents);
}

// Whether the blog's client takes many files as one change. Takes a loaded
// blog, not an ID.
function writesAtOnce(blog) {
  if (!blog || typeof blog !== "object") throw new Error("Pass a loaded blog");
  const client = clientFor(blog);
  return !!(client && typeof client.writeMany === "function");
}

// files is [{ path, sourcePath }]. The sources stay the caller's.
// options.message describes the files, for a client that records one (Git's
// commit message); the others ignore it.
async function writeMany(blog, files, options = {}) {
  blog = await resolve(blog);
  if (!files.length) return;

  if (writesAtOnce(blog)) {
    await clientFor(blog).writeMany(blog.id, files, options);
    return;
  }

  for (const file of files) await writeFrom(blog, file.path, file.sourcePath);
}

async function remove(blog, path) {
  blog = await resolve(blog);
  const client = clientFor(blog);

  if (!client) await require("../storage/folder").remove(blog.id, path);
  else await client.remove(blog.id, path);
}

// Creates a directory, and its parents. Only a blog with no client: the
// clients have no way to make an empty directory, and one with something in
// it is made by writing the file.
async function mkdir(blog, path) {
  blog = await resolve(blog);

  if (clientFor(blog)) return;

  await require("../storage/folder").mkdir(blog.id, path);
}

module.exports = { write, writeFrom, writeMany, writesAtOnce, remove, mkdir };
