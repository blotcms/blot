describe("sandbox zip-index and zip-entries jobs", function () {
  const crypto = require("crypto");
  const zlib = require("zlib");
  const { Readable } = require("stream");
  const zip = require("../zip");

  // A zip built by hand, so a spec can make one any way it likes, hostile
  // included. files: [{ name, data, deflate, mode, localName, crc }]
  function build(files) {
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const file of files) {
      const data = Buffer.from(file.data);
      const body = file.deflate ? zlib.deflateRawSync(data) : data;
      const name = file.rawName || Buffer.from(file.name);
      const localName =
        file.rawName || Buffer.from(file.localName || file.name);
      const flags = file.rawName ? 0 : 0x0800;
      const crc = file.crc === undefined ? zlib.crc32(data) : file.crc;
      const method = file.deflate ? 8 : 0;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(localName.length, 26);
      locals.push(local, localName, body);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(0x031e, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(flags, 8);
      central.writeUInt16LE(method, 10);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(body.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(name.length, 28);
      central.writeUInt32LE(((file.mode || 0o100644) << 16) >>> 0, 38);
      central.writeUInt32LE(offset, 42);
      centrals.push(central, name);

      offset += 30 + localName.length + body.length;
    }

    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, directory, end]);
  }

  const index = (archive) =>
    zip.index(archive.length, async (start) => archive.subarray(start));

  // Every entry's contents, through zip-entries
  async function extract(archive, entries) {
    const start = entries[0].offset;
    const got = {};
    const verified = [];

    await zip.extract(
      entries,
      start,
      Readable.from([archive.subarray(start)]),
      {
        write: async (entry, chunks) => {
          const parts = [];
          for await (const chunk of chunks) parts.push(Buffer.from(chunk));
          got[entry.name] = Buffer.concat(parts);
        },
        verified: async (entry) => verified.push(entry.name),
      }
    );

    return { got, verified };
  }

  async function reason(promise) {
    try {
      await promise;
    } catch (err) {
      return err.reason || err.message;
    }
    return null;
  }

  const big = crypto.randomBytes(3 * 1024 * 1024);

  const files = [
    { name: "folder/", data: "" },
    { name: "folder/a.txt", data: "hello", deflate: true },
    { name: "folder/b.txt", data: "stored" },
    { name: "folder/big.bin", data: big, deflate: true },
  ];

  it("lists an archive's entries and inflates the ones asked for", async function () {
    const archive = build(files);
    const entries = await index(archive);

    expect(entries.map((e) => e.name)).toEqual(files.map((f) => f.name));
    expect(entries[1].method).toBe(8);

    const wanted = entries.filter((e) => !e.name.endsWith("/"));
    const { got, verified } = await extract(archive, wanted);

    expect(got["folder/a.txt"].toString()).toBe("hello");
    expect(got["folder/b.txt"].toString()).toBe("stored");
    expect(got["folder/big.bin"].equals(big)).toBe(true);
    expect(verified).toEqual(wanted.map((e) => e.name));
  });

  it("skips the entries it isn't asked for", async function () {
    const archive = build(files);
    const entries = await index(archive);
    const { got } = await extract(archive, [entries[3]]);

    expect(Object.keys(got)).toEqual(["folder/big.bin"]);
  });

  it("refuses upward and absolute paths, and symlinks", async function () {
    expect(
      await reason(index(build([{ name: "../escape.txt", data: "x" }])))
    ).toMatch(/path|read/);
    expect(
      await reason(index(build([{ name: "/etc/passwd", data: "x" }])))
    ).toMatch(/path|read/);
    expect(
      await reason(
        index(build([{ name: "link", data: "/etc/passwd", mode: 0o120777 }]))
      )
    ).toBe("symlink");
  });

  it("refuses a directory which doesn't fit in the tail it is sent", async function () {
    const archive = build(files);
    const tail = archive.subarray(-30);
    const { meta, outputs } = await require("../jobs/zip-index").run(
      Object.assign(
        { size: archive.length, tailOffset: archive.length - tail.length },
        zip.LIMITS
      ),
      tail
    );

    expect(meta.error.reason).toMatch(/tail|zip|read/);
    expect(outputs).toEqual([]);
  });

  it("fails an entry whose local header names another file", async function () {
    const archive = build([
      { name: "folder/a.txt", localName: "folder/z.txt", data: "hello" },
    ]);
    const entries = await index(archive);

    expect(await reason(extract(archive, entries))).toBeTruthy();
  });

  it("fails an entry whose contents don't match its CRC-32", async function () {
    const archive = build([{ name: "folder/a.txt", data: "hello", crc: 1234 }]);
    const entries = await index(archive);
    const verified = [];

    await expectAsync(
      zip.extract(entries, 0, Readable.from([archive]), {
        write: async (entry, chunks) => {
          for await (const chunk of chunks) chunk;
        },
        verified: async (entry) => verified.push(entry.name),
      })
    ).toBeRejected();

    expect(verified).toEqual([]);
  });

  it("refuses arguments with entries out of order", async function () {
    const archive = build(files);
    const entries = await index(archive);

    expect(
      await reason(extract(archive, [entries[2], entries[1]]))
    ).toBeTruthy();
  });

  it("matches names in the archive's own encoding, not only UTF-8", async function () {
    // 0x82 is é in CP437, which an archive without the UTF-8 flag uses
    const archive = build([
      {
        name: "é.txt",
        rawName: Buffer.concat([Buffer.from([0x82]), Buffer.from(".txt")]),
        data: "accent",
      },
    ]);
    const entries = await index(archive);

    expect(entries[0].name).toBe("é.txt");

    const { got } = await extract(archive, entries);
    expect(got["é.txt"].toString()).toBe("accent");
  });

  it("takes at most a batch of entries at once", async function () {
    const many = Array.from({ length: zip.MAX_BATCH_ENTRIES + 1 }, (_, i) => ({
      name: "f" + i,
      offset: i,
      compressedSize: 0,
      uncompressedSize: 0,
      method: 0,
      crc32: 0,
    }));

    expect(
      await reason(
        zip.extract(many, 0, Readable.from([Buffer.alloc(0)]), {
          write: async () => {},
          verified: async () => {},
        })
      )
    ).toMatch(/at most/);
  });
});
