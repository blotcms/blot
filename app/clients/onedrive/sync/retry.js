const client = require("../../../models/client");

// Items a sync couldn't apply (a download that failed, a removal refused),
// with how many syncs in a row have failed on each. The next sync fetches
// each by ID and tries again, so one failure doesn't hold back the delta
// link. After MAX_ATTEMPTS the item is given up on and left to the daily
// full resync. The key starts blog:<blogID>: so removing a site removes it.
const MAX_ATTEMPTS = 3;

const key = (blogID) => "blog:" + blogID + ":onedrive:retry";

// Map(id -> failed attempts so far)
async function load(blogID) {
  const row = (await client.hGetAll(key(blogID))) || {};
  const result = new Map();
  for (const id in row) result.set(id, parseInt(row[id], 10) || 0);
  return result;
}

// Counts one more failure for each ID and forgets those which succeeded.
// Resolves to the IDs given up on, which are forgotten too.
async function update(blogID, { failed = [], succeeded = [] }) {
  const counts = failed.length ? await load(blogID) : new Map();
  const givenUp = [];
  const multi = client.multi();
  const forget = new Set(succeeded);

  for (const id of failed) {
    const attempts = (counts.get(id) || 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      givenUp.push(id);
      forget.add(id);
    } else {
      forget.delete(id);
      multi.hSet(key(blogID), id, String(attempts));
    }
  }

  if (forget.size) multi.hDel(key(blogID), [...forget]);
  if (failed.length || forget.size) await multi.exec();

  return givenUp;
}

async function drop(blogID) {
  await client.del(key(blogID));
}

module.exports = { load, update, drop, key, MAX_ATTEMPTS };
