// Inflates entries of a zip archive which the caller keeps, a stream in and a
// stream out, so neither the jail nor the broker nor the app ever holds more
// than a chunk of it (proxy/unit/sandbox/jail.js marks the job stream: true).
// In the jail or in-process (see ../index.js). Hostile input and args.
//
//   args:  { start, entries: [[name, offset, compressedSize, uncompressedSize,
//            method, crc32], ...] }, as zip-index gave them, in offset order
//   input: the archive's bytes from start, up to at least the end of the last
//          entry's data
//
// The output is, for each entry in turn, a line of JSON { i, size } and then
// exactly size bytes of its contents, then a line { verified: i } once its
// length and CRC-32 are checked. A caller must use an entry's bytes only once
// its verified line has come. Then { done: true }. Anything wrong (a local
// header which doesn't match the central directory, a bad CRC, more or fewer
// bytes than declared, input cut short) throws, which fails the job.

const zlib = require("zlib");
const yauzl = require("yauzl");
const { Readable } = require("stream");

const LOCAL_HEADER = 0x04034b50;
const LOCAL_HEADER_BYTES = 30;
const STORED = 0;
const DEFLATED = 8;
// With names of up to 4 KiB, the arguments line stays under the 8 MiB
// jobs/main.js reads for it
const MAX_ENTRIES = 1000;
const MAX_NAME_BYTES = 4096;

function checkArgs(args) {
  if (!args || typeof args !== "object") throw new Error("invalid arguments");

  const { start, entries } = args;

  if (!Number.isSafeInteger(start) || start < 0)
    throw new Error("invalid start");

  if (
    !Array.isArray(entries) ||
    entries.length < 1 ||
    entries.length > MAX_ENTRIES
  )
    throw new Error("invalid entries");

  let position = start;

  return entries.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 6)
      throw new Error("invalid entry");

    const [name, offset, compressedSize, uncompressedSize, method, crc32] =
      entry;

    if (
      typeof name !== "string" ||
      !name ||
      Buffer.byteLength(name) > MAX_NAME_BYTES ||
      ![offset, compressedSize, uncompressedSize, crc32].every(
        (n) => Number.isSafeInteger(n) && n >= 0
      ) ||
      (method !== STORED && method !== DEFLATED) ||
      (method === STORED && compressedSize !== uncompressedSize) ||
      offset < position
    )
      throw new Error("invalid entry");

    position = offset + LOCAL_HEADER_BYTES + compressedSize;

    return { name, offset, compressedSize, uncompressedSize, method, crc32 };
  });
}

// Reads a stream a given number of bytes at a time
class Bytes {
  constructor(input) {
    this.iterator = input[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
  }

  async fill() {
    const next = await this.iterator.next();
    if (next.done) throw new Error("input ended early");
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, next.value])
      : Buffer.from(next.value);
  }

  // The next n bytes, for a few at a time
  async read(n) {
    while (this.buffer.length < n) await this.fill();
    const result = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return result;
  }

  async skip(n) {
    while (n > 0) {
      if (!this.buffer.length) await this.fill();
      const take = Math.min(n, this.buffer.length);
      this.buffer = this.buffer.subarray(take);
      n -= take;
    }
  }

  // The next n bytes, a chunk at a time
  async *chunks(n) {
    while (n > 0) {
      if (!this.buffer.length) await this.fill();
      const take = Math.min(n, this.buffer.length);
      yield this.buffer.subarray(0, take);
      this.buffer = this.buffer.subarray(take);
      n -= take;
    }
  }
}

// An entry's contents, a chunk at a time, inflated as they arrive. Reading
// the inflated stream is what pulls the compressed bytes through, so what is
// held is a chunk and what it inflates to.
async function* contents(bytes, entry) {
  if (entry.method === STORED) {
    yield* bytes.chunks(entry.compressedSize);
    return;
  }

  const inflate = zlib.createInflateRaw();
  const source = Readable.from(bytes.chunks(entry.compressedSize));

  source.on("error", (err) => inflate.destroy(err));
  source.pipe(inflate);

  for await (const chunk of inflate) yield chunk;
}

function line(value) {
  return Buffer.from(JSON.stringify(value) + "\n");
}

async function* stream(args, input) {
  const entries = checkArgs(args);
  const bytes = new Bytes(input);
  let position = args.start;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];

    if (entry.offset < position) throw new Error("entries overlap");

    await bytes.skip(entry.offset - position);

    const header = await bytes.read(LOCAL_HEADER_BYTES);

    if (header.readUInt32LE(0) !== LOCAL_HEADER)
      throw new Error("not a local header");

    const flags = header.readUInt16LE(6);
    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    const nameBytes = Buffer.from(await bytes.read(nameLength));
    const extra = Buffer.from(await bytes.read(extraLength));

    // Decoded as zip-index's names are (yauzl's rules: the UTF-8 flag, an
    // Info-ZIP Unicode path field, else CP437)
    const name = yauzl.getFileNameLowLevel(
      flags,
      nameBytes,
      yauzl.parseExtraFields(extra),
      false
    );

    if (name !== entry.name)
      throw new Error("local header doesn't match the directory");

    yield line({ i, size: entry.uncompressedSize });

    let size = 0;
    let crc = 0;

    for await (const chunk of contents(bytes, entry)) {
      size += chunk.length;
      if (size > entry.uncompressedSize)
        throw new Error("more bytes than declared");
      crc = zlib.crc32(chunk, crc);
      yield chunk;
    }

    if (size !== entry.uncompressedSize)
      throw new Error("fewer bytes than declared");

    if (crc !== entry.crc32) throw new Error("bad CRC-32");

    yield line({ verified: i });

    position =
      entry.offset +
      LOCAL_HEADER_BYTES +
      nameLength +
      extraLength +
      entry.compressedSize;
  }

  yield line({ done: true });
}

module.exports = { stream, MAX_ENTRIES };
