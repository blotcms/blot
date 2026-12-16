const client = require("../client");
const config = require("../../config");
const folder = require("../../storage/folder");
const assets = require("../../storage/assets");
const get = require("./get");
const set = require("./set");
const key = require("./key");
const templateKey = require("../template/key");
const BackupDomain = require("./util/backupDomain");
const flushCache = require("./flushCache");
const folderLock = require("../../sync/lock");
const purgeQueue = require("../../cdn/purgeQueue");
const dropTemplate = require("../template/drop");

const START_CURSOR = "0";
const SCAN_SIZE = 1000;
// The most keys deleted by one UNLINK
const UNLINK_SIZE = 250;
const BLOG_ID_REGEX = /^blog_[a-f0-9]+$/;

function isValidBlogID(blogID) {
  return typeof blogID === "string" && BLOG_ID_REGEX.test(blogID);
}

// How long a removal has to finish before the scheduler resumes it
const RESUME_AFTER_MS = 10 * 60 * 1000;

// Resolves to the removed blog. Rejects with the error that stopped the
// removal: an invalid id, no such blog, or a failed step.
//
// A removal is a series of steps, and the process can be killed between any
// two (a deploy). The blog is recorded in key.removing before the first step
// and dropped after the last, and every step can be run again on a half
// removed blog, so scheduler/resume-blog-removal can finish what was
// interrupted by calling remove again.
const remove = async function remove(blogID) {
  if (!isValidBlogID(blogID)) throw new Error("Invalid blog id");

  const blog = await get({ id: blogID });

  if (!blog || !blog.id) {
    // The hash is deleted with the last step but one, so a blog that is
    // recorded as being removed and has no hash only needs its leftovers
    // cleaned up. Anything else was never a blog.
    if ((await client.zScore(key.removing, blogID)) === null)
      throw new Error("No blog");

    await finishWithoutRecord(blogID);
    await markRemoved(blogID);
    return { id: blogID };
  }

  // NX: a resumed removal keeps the time the scheduler set for it
  await client.zAdd(
    key.removing,
    { score: Date.now() + RESUME_AFTER_MS, value: blogID },
    { NX: true }
  );

  // Syncing needs the blog enabled, and so does disconnecting the client
  // (it takes the sync lock). A disabled blog is only enabled for that.
  if (blog.client && blog.isDisabled) {
    await set(blogID, { isDisabled: false });
    await flushCache(blogID);
  }

  // The order of these tasks is important right now.
  // For example, if you wipe the blog's folder before disconnecting
  // the client, you might run into an error. It would be nice to
  // be able to run them in parallel though
  await disconnectClient(blog);

  // The site stops serving from here, rather than being enabled until the
  // last step: a removal that is interrupted doesn't leave it public
  if (!blog.isDisabled || blog.client) {
    await set(blogID, { isDisabled: true });
    await flushCache(blogID);
  }

  await updateUser(blog);
  await dropFromDiscover(blog);
  await wipeFolders(blog);
  await dropTemplates(blog);
  // Before deleteKeys, which deletes its record of what to take down
  await require("../../helper/cdnSpike/lifecycle").removed(blogID);
  await deleteKeys(blog);
  await deleteLookups(blogID);
  await purgeQueue.blog(blog.id);
  await markRemoved(blogID);

  return blog;
};

async function markRemoved(blogID) {
  const multi = client.multi();

  multi.zRem(key.removing, blogID);
  multi.hDel(key.removalAttempts, blogID);
  await multi.exec();
}

// What is left once the blog's hash is gone: its keys went before it (deleteKeys
// deletes the hash last), so it is the Discover posts, folder and generated
// files, the former handles and hosts which name it, and the CDN purge.
async function finishWithoutRecord(blogID) {
  await dropFromDiscover({ id: blogID });
  await wipeFolders({ id: blogID });
  await deleteLookups(blogID);
  await purgeQueue.blog(blogID);
}

// Required here, not at the top: models/discover requires models/blog
async function dropFromDiscover(blog) {
  await require("../discover").removeBlog(blog.id);
}

async function wipeFolders(blog) {
  if (!blog.id || typeof blog.id !== "string")
    throw new Error("Invalid blog id");

  // removeAll only ever deletes the one folder named for the blog (blog IDs
  // must be a single path segment), never anything above or beside it
  await Promise.all([
    folder.removeAll(blog.id),
    assets.removeAll(blog.id),
    require("../../export/job").removeAll(blog.id),
  ]);
}

// deleteKeys removes a template's keys but not its rendered CDN outputs
// (cdn:rendered:<hash>), which sit under no blog prefix, and queues no purge
// of its CDN urls. Template.drop does both. A template that fails to drop is
// logged and doesn't stop the removal.
async function dropTemplates(blog) {
  const templateIDs = await client.sMembers(templateKey.blogTemplates(blog.id));
  const prefix = blog.id + ":";

  for (const templateID of templateIDs) {
    try {
      if (templateID.indexOf(prefix) !== 0)
        throw new Error("Template is not owned by the blog");

      await dropTemplate.byID(blog.id, templateID);
    } catch (err) {
      console.error("Error dropping template", templateID, err);
    }
  }
}

// Deletes the blog's keys: every template:<id>:* and blog:<id>:* key, page
// by page as SCAN finds them, at most UNLINK_SIZE in each command, so a very
// large blog never blocks Redis for long. The blog's hash, its handle and
// domain keys and its place in the blogs set go last, in one transaction: a
// removal killed before then still finds the blog and is resumed, which
// deletes what the first run didn't reach.
async function deleteKeys(blog) {
  const info = key.info(blog.id);

  // A sync (or a script under sync/hold) may still hold the folder
  // lock. Deleting it under them makes their release find it gone, and
  // a holder whose lock is lost crashes the process. The holder
  // releases it, or it expires on its own within the lock's TTL. So do
  // the keys a disconnect's seize (sync/seize.js) leaves: without them, a
  // holder it took the lock from would crash instead of stopping.
  const keep = new Set([
    info,
    folderLock.key(blog.id),
    folderLock.cancelKey(blog.id),
    folderLock.seizedKey(blog.id),
  ]);

  for (const pattern of [
    "template:" + blog.id + ":*",
    "blog:" + blog.id + ":*",
  ]) {
    await scanAll(pattern, async function (keys) {
      await unlinkInBatches(keys.filter((name) => !keep.has(name)));
    });
  }

  const last = [
    info,
    "template:owned_by:" + blog.id,
    templateKey.folderPendingRemoval(blog.id),
    templateKey.folderFresh(blog.id),
  ];

  if (blog.handle) {
    last.push("handle:" + blog.handle);
    last.push("domain:" + blog.handle + "." + config.host);
  }

  if (blog.domain) {
    last.push("domain:" + blog.domain);
    last.push("domain:" + BackupDomain(blog.domain));
  }

  const multi = client.multi();
  multi.unlink(last);
  multi.sRem(key.ids, blog.id);
  await multi.exec();
}

async function unlinkInBatches(keys) {
  for (let i = 0; i < keys.length; i += UNLINK_SIZE) {
    await client.unlink(keys.slice(i, i + UNLINK_SIZE));
  }
}

// Calls async onPage(keys) for each page of keys SCAN finds which match
// pattern. Keys deleted by onPage meanwhile are fine: SCAN still returns
// every key which exists for the whole scan.
async function scanAll(pattern, onPage) {
  let cursor = START_CURSOR;

  do {
    const res = await client.scan(cursor, {
      MATCH: pattern,
      COUNT: SCAN_SIZE,
    });

    if (!res || typeof res !== "object") {
      throw new Error("Unexpected SCAN reply: " + JSON.stringify(res));
    }

    cursor = String(res.cursor);

    if (Array.isArray(res.keys) && res.keys.length) await onPage(res.keys);
  } while (cursor !== START_CURSOR);
}

// Deletes the handle: and domain: keys which still name the blog: Blog.set
// keeps a former handle's key so the old address redirects, and the www or
// apex form of a domain can name it too. Run once the blog has left the
// blogs set, so its current handle stays claimed until then. Compared and
// deleted in one step: a key which names another blog by then must stay.
const DELETE_IF_NAMES_BLOG = `
for i, name in ipairs(KEYS) do
  if redis.call("GET", name) == ARGV[1] then redis.call("DEL", name) end
end
return 0`;

// One pass over the keyspace for both prefixes: a glob has no alternation,
// so this pattern matches "handle:" and "domain:" letter by letter (and a
// few made-up words besides, which the prefix check drops)
const LOOKUP_PATTERN = "[hd][ao][nm][da][li][en]:*";
const LOOKUP_PREFIXES = ["handle:", "domain:"];

async function deleteLookups(blogID) {
  await scanAll(LOOKUP_PATTERN, async function (found) {
    const keys = found.filter((name) =>
      LOOKUP_PREFIXES.some((prefix) => name.startsWith(prefix))
    );

    if (!keys.length) return;

    const values = await client.sendCommand(["MGET", ...keys]);
    const naming = keys.filter(function (name, i) {
      return values[i] === blogID;
    });

    if (naming.length)
      await client.eval(DELETE_IF_NAMES_BLOG, {
        keys: naming,
        arguments: [blogID],
      });
  });
}

async function disconnectClient(blog) {
  const clients = require("../../clients");

  if (!blog.client || !clients[blog.client]) return;

  try {
    await clients[blog.client].disconnect(blog.id);
  } catch (err) {
    // we still want to continue even if there is an error
    console.error("Error disconnecting client:", err);
  }
}

async function updateUser(blog) {
  const User = require("../user");
  const user = await User.getById(blog.owner);

  // If the user has already been deleted then
  // we don't need to worry about this.
  if (!user || !user.blogs) return;

  const changes = {};

  const blogs = user.blogs.filter(function (otherBlogID) {
    return otherBlogID !== blog.id;
  });

  if (blogs.length !== user.blogs.length) changes.blogs = blogs;

  if (user.lastSession === blog.id) changes.lastSession = "";

  // A resumed removal finds the user already updated
  if (!Object.keys(changes).length) return;

  await User.set(blog.owner, changes);
}

module.exports = remove;
module.exports.RESUME_AFTER_MS = RESUME_AFTER_MS;
module.exports.UNLINK_SIZE = UNLINK_SIZE;
