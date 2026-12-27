const client = require("../client");
const Entry = require("../entry");
const ensure = require("../../helper/ensure");
const key = require("./key");
const postID = require("./postID");
const photos = require("./photos");

// A record is a post of a blog's, or a screenshot of a featured site's home
// page (type "screenshot", without an entry), which the maintainer places in
// the timeline to show off a site
const SCREENSHOT = "screenshot";

function deserialize(id, hash) {
  if (!hash || !hash.blogID) return null;

  const type = hash.type === SCREENSHOT ? SCREENSHOT : "post";

  if (type === "post" && !hash.entryID) return null;

  let saved;

  try {
    saved = JSON.parse(hash.photos || "[]");
  } catch (err) {
    saved = [];
  }

  return {
    id,
    type,
    blogID: hash.blogID,
    entryID: hash.entryID || "",
    photos: Array.isArray(saved) ? saved : [],
    added: parseInt(hash.added, 10) || 0,
    // Whether the card shows the post's text above its photos
    showText: hash.showText === "1",
    // Text the maintainer wrote for the card, shown in place of the post's
    text: hash.text || "",
    // Whether the card leaves out the post's title
    hideTitle: hash.hideTitle === "1",
    // A title the maintainer wrote for the card, shown in place of the post's
    title: hash.title || "",
    // The photos are stacked down the card, one under another, rather than
    // in a row: a card merged from several posts (merge, below)
    stacked: hash.stacked === "1",
    // The page a screenshot shows and links to, e.g. "/works"; empty for the
    // home page
    path: hash.path || "",
  };
}

// Resolves to the post, or null
async function get(id) {
  ensure(id, "string");
  return deserialize(id, await client.hGetAll(key.post(id)));
}

// Resolves to the posts that exist, in the order asked for
async function getMany(ids) {
  ensure(ids, "array");

  if (!ids.length) return [];

  const multi = client.multi();
  for (const id of ids) multi.hGetAll(key.post(id));
  const hashes = await multi.exec();

  return ids.map((id, i) => deserialize(id, hashes[i])).filter(Boolean);
}

async function has(blogID, entryID) {
  return !!(await client.exists(key.post(postID(blogID, entryID))));
}

// Adds a post, or replaces the photos of one already on Discover. photos are
// the derived ones, from photos.derive. The feed is in the order the posts
// were published, so the post's date is its score; a post without one goes
// by when it was added. options.showText shows the post's text above its photos; left out, it stays as it was.
// Resolves to the post.
async function add(blogID, entryID, saved, options = {}) {
  ensure(blogID, "string").and(entryID, "string").and(saved, "array");

  const id = postID(blogID, entryID);
  const existing = await get(id);
  const added = existing ? existing.added : Date.now();

  const entry = await Entry.get(blogID, entryID);
  const published =
    entry && entry.dateStamp > 0 ? Math.round(entry.dateStamp) : added;

  await client
    .multi()
    .hSet(key.post(id), {
      blogID,
      entryID,
      photos: JSON.stringify(saved),
      added: String(added),
      showText: (
        options.showText === undefined
          ? existing && existing.showText
          : options.showText
      )
        ? "1"
        : "0",
    })
    .zAdd(key.posts(), { score: published, value: id })
    .sAdd(key.blog(blogID), id)
    .exec();

  if (existing) {
    const kept = saved.map((photo) => photo.path);
    await photos.remove(
      blogID,
      existing.photos.filter((photo) => kept.indexOf(photo.path) === -1)
    );
  }

  return get(id);
}

// Shows or hides the post's text above its photos. Resolves to the post, or
// null when it isn't on Discover.
async function setShowText(id, show) {
  ensure(id, "string");
  if (!(await client.exists(key.post(id)))) return null;
  await client.hSet(key.post(id), "showText", show ? "1" : "0");
  return get(id);
}

// Shows or hides the post's title on its card. Resolves to the post, or
// null when it isn't on Discover.
async function setShowTitle(id, show) {
  ensure(id, "string");
  if (!(await client.exists(key.post(id)))) return null;
  if (show) await client.hDel(key.post(id), "hideTitle");
  else await client.hSet(key.post(id), "hideTitle", "1");
  return get(id);
}

// Sets the card's own text, shown in place of the post's: above the photos,
// or as the excerpt of a card without them. An empty text goes back to the
// post's. Re-adding the post keeps it. Resolves to the post, or null when it
// isn't on Discover.
async function setText(id, text) {
  ensure(id, "string").and(text, "string");
  if (!(await client.exists(key.post(id)))) return null;
  // Paragraphs are kept, split by a blank line; other whitespace is folded
  text = text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
  if (text) await client.hSet(key.post(id), "text", text);
  else await client.hDel(key.post(id), "text");
  return get(id);
}

// Sets the card's own title, shown in place of the post's (for a post titled
// "Untitled", say). An empty title goes back to the post's. Resolves to the
// post, or null when it isn't on Discover.
async function setTitle(id, title) {
  ensure(id, "string").and(title, "string");
  if (!(await client.exists(key.post(id)))) return null;
  title = title.replace(/\s+/g, " ").trim();
  if (title) await client.hSet(key.post(id), "title", title);
  else await client.hDel(key.post(id), "title");
  return get(id);
}

// Puts a screenshot of a site's home page, or of the page at options.path
// (e.g. "/works"), on Discover. data is the image
// (a Buffer), stored resized like a post's photos. A screenshot has no date:
// options.score places it in the timeline (ms, as a post's date), and left
// out it goes at the top, as if published now. Resolves to the record.
async function addScreenshot(blogID, data, options = {}) {
  ensure(blogID, "string");

  const added = Date.now();
  const score = Number.isFinite(options.score)
    ? Math.round(options.score)
    : added;
  const id = postID(blogID, SCREENSHOT + ":" + added + ":" + Math.random());
  const saved = [await photos.deriveData(blogID, id, data)];
  const path =
    typeof options.path === "string" && options.path.startsWith("/")
      ? options.path
      : "";

  await client
    .multi()
    .hSet(key.post(id), {
      type: SCREENSHOT,
      blogID,
      photos: JSON.stringify(saved),
      added: String(added),
      ...(path && path !== "/" ? { path } : {}),
    })
    .zAdd(key.posts(), { score, value: id })
    .sAdd(key.blog(blogID), id)
    .exec();

  return get(id);
}

// The score to give a record placed just below the post with this ID in the
// timeline: between it and the next one down. Resolves to null when the post
// isn't on Discover.
async function scoreBelow(id) {
  ensure(id, "string");

  const score = await client.zScore(key.posts(), id);
  if (score === null || score === undefined) return null;

  const [next] = await client.zRangeWithScores(
    key.posts(),
    "(" + score,
    "-inf",
    { BY: "SCORE", REV: true, LIMIT: { offset: 0, count: 1 } }
  );

  // Scores stay whole numbers: the page's cursor is read with parseInt
  const below = next ? Math.floor((score + next.score) / 2) : score - 1;
  return below > (next ? next.score : -Infinity) ? below : score - 1;
}

// Removes a post and its derived photos. Resolves to true if it was there.
async function remove(id) {
  ensure(id, "string");

  const post = await get(id);

  await client.multi().zRem(key.posts(), id).del(key.post(id)).exec();

  if (!post) return false;

  await client.sRem(key.blog(post.blogID), id);
  await photos.remove(post.blogID, post.photos);

  return true;
}

// Removes a blog's screenshots other than the one with this ID, so a site has
// one at a time. Its posts stay. Resolves to the IDs removed.
async function removeOtherScreenshots(blogID, id) {
  ensure(blogID, "string").and(id, "string");

  const records = await getMany(await client.sMembers(key.blog(blogID)));
  const others = records
    .filter((record) => record.type === SCREENSHOT && record.id !== id)
    .map((record) => record.id);

  for (const other of others) await remove(other);

  return others;
}

// Merges other posts of the same site into the post with this ID: their
// photos go under its own, stacked down one card, each still linking to its
// own post and shown only while it is in that post (list.js), and the other
// posts leave Discover. The card keeps the first post's title, date and
// place. Resolves to the merged post, or null when a post isn't on Discover.
async function merge(id, otherIDs) {
  ensure(id, "string").and(otherIDs, "array");

  const first = await get(id);
  if (!first || first.type !== "post") return null;

  const others = [];
  for (const otherID of otherIDs) {
    const other = await get(otherID);
    if (!other || other.type !== "post" || otherID === id) return null;
    if (other.blogID !== first.blogID)
      throw new Error("Posts from different sites can't be merged");
    others.push(other);
  }

  const merged = first.photos.concat(
    ...others.map((other) =>
      other.photos.map((photo) => ({
        ...photo,
        entryID: photo.entryID || other.entryID,
      }))
    )
  );

  const multi = client
    .multi()
    .hSet(key.post(id), { photos: JSON.stringify(merged), stacked: "1" });

  // The other posts' photos now belong to this one, so they are kept
  for (const other of others)
    multi
      .zRem(key.posts(), other.id)
      .del(key.post(other.id))
      .sRem(key.blog(first.blogID), other.id);

  await multi.exec();

  return get(id);
}

// Removes every post of a blog. Resolves to how many there were.
async function removeBlog(blogID) {
  ensure(blogID, "string");

  const ids = await client.sMembers(key.blog(blogID));

  for (const id of ids) await remove(id);

  await client.del(key.blog(blogID));
  await require("./profile").remove(blogID);

  return ids.length;
}

module.exports = {
  get,
  getMany,
  has,
  add,
  setShowText,
  setShowTitle,
  setText,
  setTitle,
  merge,
  addScreenshot,
  scoreBelow,
  remove,
  removeOtherScreenshots,
  removeBlog,
};
