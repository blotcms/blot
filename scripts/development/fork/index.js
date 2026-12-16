// Local (development container) half of `npm run fork`.
//
//   node scripts/development/fork create <handle> < settings.json
//     Creates a blog on example@example.com with the given handle (or the
//     first free variant of it), applies the production settings JSON read
//     from stdin (see scripts/blog/export-settings) and prints blogID=... and
//     handle=... lines.
//
//   node scripts/development/fork finish <blogID> [templateSlug]
//     Rebuilds the blog from its folder, builds the folder's templates, and
//     if a template slug is passed, switches the blog to that template, then
//     starts the folder watcher and prints url=...

const User = require("../../../app/models/user");
const Blog = require("../../../app/models/blog");
const Template = require("../../../app/models/template");
const validate = require("../../../app/models/blog/validate/handle");
const rebuild = require("../../../app/sync/rebuild");
const client = require("../../../app/models/client");
const config = require("../../../app/config");
const fs = require("fs-extra");

// app/clients/local/init.js listens here to start watching a new folder
const LOCAL_CLIENT_CHANNEL = "clients:local:new-folder";

const EMAIL = "example@example.com";

function done(err) {
  if (err) {
    console.error("Error:", err.message);
    process.exit(1);
  }
  process.exit();
}

async function freeHandle(base, attempt) {
  const candidate = attempt ? base + attempt : base;

  try {
    return await validate("", candidate);
  } catch (err) {
    if (attempt >= 50) throw err;
    return freeHandle(base, attempt + 1);
  }
}

async function create(base, settings) {
  const user = await User.getByEmail(EMAIL).catch(function () {});

  if (!user) {
    throw new Error(
      EMAIL + " not found — start the local server first (npm start)"
    );
  }

  const handle = await freeHandle(
    base.toLowerCase().replace(/[^a-z0-9]/g, ""),
    0
  );
  const blog = await Blog.create(user.uid, { handle: handle });

  // Production settings first, then the same overrides
  // app/configure-local-blogs.js gives local blogs
  const changes = Object.assign({}, settings, {
    forceSSL: false,
    client: "local",
  });

  await Blog.set(blog.id, changes);

  console.log("blogID=" + blog.id);
  console.log("handle=" + blog.handle);
}

async function finish(blogID, slug) {
  // The folder was copied into the Local client's source directory; copy it
  // from there into the blog's folder, then rebuild
  await require("../../../app/clients/local/setup").reconcileSource(blogID);
  await rebuild(blogID, {});

  // rebuild skips /Templates, so build the folder's templates explicitly
  await Template.buildFromFolder(blogID);

  if (slug) await activate(blogID, slug);

  await watch(blogID);
}

// Only after the folder is fully copied and built: the watcher ignores
// existing files, and starting it earlier races with the rsync and rebuild.
// It must start in the master process, which only hears about new folders
// through this channel (payload must be JSON).
async function watch(blogID) {
  await client.publish(
    LOCAL_CLIENT_CHANNEL,
    JSON.stringify({ blogID: blogID })
  );

  const blog = await Blog.get({ id: blogID });

  console.log("url=https://" + blog.handle + "." + config.host);
}

async function activate(blogID, slug) {
  const templateID = Template.makeID(blogID, slug);
  let template;

  try {
    template = await Template.getMetadata(templateID);
  } catch (err) {}

  if (!template) {
    throw new Error("Template " + templateID + " was not built");
  }

  await Blog.set(blogID, { template: templateID });
}

async function readSettings() {
  const input = await fs.readFile(0, "utf-8");

  try {
    return input.trim() ? JSON.parse(input) : {};
  } catch (e) {
    throw new Error("Settings on stdin are not valid JSON", { cause: e });
  }
}

async function main() {
  const command = process.argv[2];

  if (command === "create" && process.argv[3]) {
    await create(process.argv[3], await readSettings());
  } else if (command === "finish" && process.argv[3]) {
    await finish(process.argv[3], process.argv[4]);
  } else {
    throw new Error(
      "Usage: fork create <handle> | fork finish <blogID> [slug]"
    );
  }
}

main().then(() => done(), done);
