// OneDrive's QuickXorHash, the only content hash Graph guarantees for personal
// accounts (file.hashes.quickXorHash, base64). Ported from Microsoft's C#
// reference: each byte of the stream is XORed into a 160-bit circular vector
// at bit (index * 11) mod 160, then the length in bytes, as 8 little-endian
// bytes, is XORed into the vector's last 8 bytes.
// https://learn.microsoft.com/en-us/onedrive/developer/code-snippets/quickxorhash
const fs = require("fs");

const WIDTH_IN_BYTES = 20;
const SHIFT = 11;
const WIDTH_IN_BITS = WIDTH_IN_BYTES * 8;

class QuickXorHash {
  constructor() {
    this.vector = new Uint8Array(WIDTH_IN_BYTES);
    this.bit = 0;
    this.length = 0n;
  }

  update(buffer) {
    const vector = this.vector;
    let bit = this.bit;

    for (let i = 0; i < buffer.length; i++) {
      const index = bit >> 3;
      const shifted = buffer[i] << (bit & 7);
      vector[index] ^= shifted & 0xff;
      vector[(index + 1) % WIDTH_IN_BYTES] ^= shifted >> 8;
      bit = (bit + SHIFT) % WIDTH_IN_BITS;
    }

    this.bit = bit;
    this.length += BigInt(buffer.length);
    return this;
  }

  digest() {
    const out = Uint8Array.from(this.vector);
    let length = this.length;

    for (let i = 0; i < 8; i++) {
      out[WIDTH_IN_BYTES - 8 + i] ^= Number(length & 0xffn);
      length >>= 8n;
    }

    return Buffer.from(out).toString("base64");
  }
}

function ofBuffer(buffer) {
  return new QuickXorHash().update(buffer).digest();
}

// Resolves to the hash of a readable stream's bytes
function ofStream(stream) {
  return new Promise((resolve, reject) => {
    const hash = new QuickXorHash();
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest()));
  });
}

function ofFile(path) {
  return ofStream(fs.createReadStream(path));
}

module.exports = { QuickXorHash, ofBuffer, ofStream, ofFile };
