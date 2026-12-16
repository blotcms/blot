const redis = require("../../models/client");

function itemsKey(blogID) {
  return "blog:" + blogID + ":onedrive:items";
}

// ID -> { n: name, p: parent ID, d: 1 for a folder, h: quickXorHash, s: size }
async function load(blogID) {
  const row = await redis.hGetAll(itemsKey(blogID));
  const items = new Map();

  for (const id in row) items.set(id, JSON.parse(row[id]));

  return items;
}

function serialize(changed) {
  const fields = {};

  for (const [id, item] of changed) fields[id] = JSON.stringify(item);

  return fields;
}

async function save(blogID, changed, removed = []) {
  const hasChanged = !!changed && changed.size > 0;

  if (!hasChanged && !removed.length) return;

  const multi = redis.multi();

  if (hasChanged) multi.hSet(itemsKey(blogID), serialize(changed));
  if (removed.length) multi.hDel(itemsKey(blogID), removed);

  await multi.exec();
}

// The whole map at once, after a full enumeration
async function replace(blogID, map) {
  const multi = redis.multi();

  multi.del(itemsKey(blogID));
  if (map.size) multi.hSet(itemsKey(blogID), serialize(map));

  await multi.exec();
}

async function drop(blogID) {
  await redis.del(itemsKey(blogID));
}

module.exports = { load, save, replace, drop };
