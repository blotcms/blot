const crypto = require("crypto");
const config = require("../../../../config");
const MAC_SERVER_ADDRESS = config.icloud.server_address;
const MACSERVER_AUTH = config.icloud.secret; // The Macserver Authorization secret from config
const folder = require("../../../../storage/folder");
const fetch = require("../../util/rateLimitedFetchWithRetriesAndTimeout");

const DOWNLOAD_TIMEOUT_MS = 60 * 1000;

// The SHA-1 of Blot's copy: from the listing, or, where a rebuild of the
// index left it out, hashed once by stat, which keeps it in the index.
// Undefined if the copy is gone.
async function localSha1(blogID, path, local) {
  if (typeof local.sha1 === "string") return local.sha1;
  try {
    return (await folder.stat(blogID, path, { sha1: true })).sha1;
  } catch (err) {
    if (err.code === "ENOENT") return undefined;
    throw err;
  }
}

// signal: the sync lock's folder.signal, which cuts the download off.
// local: Blot's copy of the file, as localReaddir lists it, if it has one.
// Resolves to false when the macserver sent the bytes Blot already has (a
// file touched in iCloud, or clocks that differ, see localIsCurrent.js), so
// the walk doesn't report or rebuild it, and to true otherwise.
module.exports = async (blogID, path, { signal, local } = {}) => {
  const pathBase64 = Buffer.from(path).toString("base64");
  // The macserver may first run `brctl download` for an evicted file (up to
  // 15s), so allow longer than the default 10s. With readBody the timeout
  // also applies between body chunks, so a stalled body is aborted and
  // retried instead of hanging the sync (and its folder lock) forever.
  const buffer = await fetch(MAC_SERVER_ADDRESS + "/download", {
    timeout: DOWNLOAD_TIMEOUT_MS,
    readBody: true,
    signal,
    headers: { Authorization: MACSERVER_AUTH, blogID, pathBase64 },
  });

  const unchanged =
    local &&
    !local.isDirectory &&
    !local.placeholder &&
    crypto.createHash("sha1").update(buffer).digest("hex") ===
      (await localSha1(blogID, path, local));

  // Written again all the same, keeping its flags, so its modified time
  // passes iCloud's and the next walk doesn't download it again
  if (unchanged) {
    await folder.write(blogID, path, buffer, { flags: local.flags });
    return false;
  }

  await folder.write(blogID, path, buffer);
  return true;
};
