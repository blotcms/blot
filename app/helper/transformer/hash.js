const fs = require("fs-extra");
const crypto = require("crypto");
const debug = require("debug")("blot:helper:transformer:hash");

async function hash(path) {
  const hasher = crypto.createHash("sha1");

  for await (const chunk of fs.createReadStream(path)) hasher.update(chunk);

  const digest = hasher.digest("hex");
  debug(path, "hashed to", digest);
  return digest;
}

// The same hash, of bytes held in memory
hash.buffer = function (buffer) {
  return crypto.createHash("sha1").update(buffer).digest("hex");
};

module.exports = hash;
