const crypto = require("crypto");

// The git blob SHA-1 of bytes, as GitHub names a file's contents:
// sha1("blob <length>\0" + bytes)
module.exports = function blobSha(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return crypto
    .createHash("sha1")
    .update("blob " + buffer.length + "\0")
    .update(buffer)
    .digest("hex");
};
