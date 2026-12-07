// A file name cut to at most this many bytes of UTF-8, never inside a
// character. Filesystems limit a name to 255 bytes, not characters, and a
// character outside ASCII takes up to four.
module.exports = function truncateName(name, bytes) {
  let result = "";
  let length = 0;
  for (const character of name) {
    length += Buffer.byteLength(character);
    if (length > bytes) break;
    result += character;
  }
  return result;
};
