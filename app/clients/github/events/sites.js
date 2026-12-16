const clfdate = require("../../../helper/clfdate");
const database = require("../database");
const { followUps } = require("../sync");

// Shared by the handlers for changes on GitHub: marking a site's record and
// syncing it afterwards. A mark is cleared by the next successful pull
// (sync/pull.js writes error: ""), so a handler that guessed wrong heals.
//
// A site whose setup is unfinished (preparing) or failed (SETUP_FAILED) is
// left alone: overwriting SETUP_FAILED, then clearing it, would let the next
// sync pull GitHub's files over a half-finished setup. Setup's own copy
// fails if it can't read the repository, and Try again starts it afresh.
function inSetup(record) {
  return !!record.preparing || record.error === "SETUP_FAILED";
}

// Saves what is wrong with the site, keeping how long it has been wrong
async function mark(blogID, code) {
  const record = await database.get(blogID);
  if (!record || inSetup(record)) return;
  await database.set(blogID, {
    error: code,
    error_since: (record.error === code && record.error_since) || Date.now(),
  });
}

// Clears the site's error, if it is the one given
async function clear(blogID, code) {
  const record = await database.get(blogID);
  if (record && !inSetup(record) && record.error === code)
    await database.set(blogID, { error: "" });
}

// Syncs the site now, or leaves a follow-up if another sync holds the lock.
// Never rejects. Does nothing for a site in setup (sync/index.js).
async function resync(blogID) {
  try {
    await followUps.run(blogID);
  } catch (err) {
    console.error(clfdate(), "GitHub: sync error", blogID, err);
  }
}

module.exports = { mark, clear, resync };
