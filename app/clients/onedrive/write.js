const folder = require("../../storage/folder");
const guard = require("../../storage/folder/guard");
const shouldIgnoreFile = require("../util/shouldIgnoreFile");
const persistError = require("./util/persistError");
const { SOURCES, isRetryable } = require("./util/classifyError");
const items = require("./items");
const { entryOf } = require("./sync/resolve");

const database = () => require("./database");
const Graph = (...args) => require("./util/graph")(...args);

const ATTEMPTS = 3;

// Tries fn again after a transient failure, waiting a little longer each time
async function retry(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= ATTEMPTS || !isRetryable(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

// Writes a file for Blot (the template editor, a new post), inside the
// caller's lock: OneDrive first, then Blot's folder. The other way round, a
// process killed between the two leaves a file only Blot has, which the next
// resync removes since OneDrive lacks it; this way OneDrive has it and the
// next sync downloads it. The item Graph returns goes into the item map, so
// the delta which echoes the upload finds nothing to do.
async function write(blogID, path, contents) {
  if (shouldIgnoreFile(path)) {
    throw new Error(`Cannot write ignored file: ${path}`);
  }

  const account = await database().get(blogID);

  if (!account || !account.folder_id) {
    throw new Error("This site is not connected to OneDrive");
  }

  let graph;

  try {
    graph = await Graph(blogID);
  } catch (err) {
    await persistError(blogID, err, SOURCES.AUTH).catch(() => {});
    throw err;
  }

  const body = Buffer.isBuffer(contents)
    ? contents
    : Buffer.from(String(contents));
  const relative = String(path).replace(/^\/+/, "");

  try {
    // A disconnect has stopped the sync this runs in (sync/seize.js): its
    // write to Blot's folder below would be refused, so don't upload either
    guard.check(blogID);
    const item = await graph.upload(
      account.folder_id,
      relative,
      body,
      body.length
    );
    const entry = entryOf(item);
    if (entry) await items.save(blogID, new Map([[item.id, entry]]), []);
    await folder.write(blogID, path, body);
  } catch (err) {
    await persistError(blogID, err, SOURCES.APPLY).catch(() => {});
    throw err;
  }

  // A successful upload shows sign-in, the folder and storage are fine
  if (account.error_code) {
    await database()
      .set(blogID, { error_code: 0 })
      .catch(() => {});
  }
}

module.exports = (blogID, path, contents) =>
  retry(() => write(blogID, path, contents));
