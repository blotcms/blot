const webloc = require("../index");
const folder = require("../../../../storage/folder");

describe("webloc converter", function () {
  global.test.blog();

  // Resolves to { err, result }
  async function read(blog, path) {
    try {
      const [result] = await webloc.read(blog, path);
      return { err: null, result: result };
    } catch (err) {
      return { err: err, result: undefined };
    }
  }

  it("extracts a URL from an XML webloc file (Chrome/Firefox format)", async function () {
    const test = this;
    const path = "/link.webloc";

    await folder.writeFrom(test.blog.id, path, __dirname + path);

    const { err, result } = await read(test.blog, path);
    if (err) throw err;
    expect(result).toEqual(
      '<p><a href="https://example.com/xml-bookmark" class="bookmark">link</a></p>'
    );
  });

  it("extracts a URL from a binary plist webloc file (Safari format)", async function () {
    const test = this;
    const path = "/safari.webloc";

    await folder.writeFrom(test.blog.id, path, __dirname + path);

    const { err, result } = await read(test.blog, path);
    if (err) throw err;
    expect(result).toEqual(
      '<p><a href="https://example.com/safari-bookmark" class="bookmark">safari</a></p>'
    );
  });

  it("extracts a URL from a Windows .url InternetShortcut file", async function () {
    const test = this;
    const path = "/shortcut.url";

    await folder.writeFrom(test.blog.id, path, __dirname + path);

    const { err, result } = await read(test.blog, path);
    if (err) throw err;
    expect(result).toEqual(
      '<p><a href="https://example.com/windows-shortcut" class="bookmark">shortcut</a></p>'
    );
  });

  it("returns an error for a file which is not a valid webloc, bplist or InternetShortcut", async function () {
    const test = this;
    const path = "/invalid.webloc";

    await folder.writeFrom(test.blog.id, path, __dirname + path);

    const { err, result } = await read(test.blog, path);
    expect(err).toBeTruthy();
    expect(err.message).toEqual("Invalid webloc file");
    expect(result).toBeUndefined();
  });

  it("returns an error when the file does not exist", async function () {
    const test = this;
    const path = "/does-not-exist.webloc";

    const { err, result } = await read(test.blog, path);
    expect(err).toBeTruthy();
    expect(result).toBeUndefined();
  });

  it("recognizes .webloc and .url paths and rejects others", function () {
    expect(webloc.is("/file.webloc")).toBe(true);
    expect(webloc.is("/file.WEBLOC")).toBe(true);
    expect(webloc.is("/file.url")).toBe(true);
    expect(webloc.is("/file.URL")).toBe(true);
    expect(webloc.is("/file.txt")).toBe(false);
  });

  // A binary plist holding an array of count integers (all 0): count + 1
  // objects, with 2-byte references and 4-byte offsets
  function plistWithObjects(count) {
    const header = Buffer.from("bplist00", "latin1");
    const array = Buffer.alloc(4 + 2 * count);
    array.writeUInt8(0xaf, 0); // an array whose length follows as an int
    array.writeUInt8(0x11, 1); // a 2-byte int
    array.writeUInt16BE(count, 2);
    for (let i = 0; i < count; i++) array.writeUInt16BE(i + 1, 4 + 2 * i);
    const integers = Buffer.alloc(2 * count);
    for (let i = 0; i < count; i++) integers.writeUInt8(0x10, 2 * i);
    const offsets = Buffer.alloc(4 * (count + 1));
    offsets.writeUInt32BE(header.length, 0);
    for (let i = 0; i < count; i++)
      offsets.writeUInt32BE(header.length + array.length + 2 * i, 4 * (i + 1));
    const trailer = Buffer.alloc(32);
    trailer.writeUInt8(4, 6); // offset size
    trailer.writeUInt8(2, 7); // object reference size
    trailer.writeBigUInt64BE(BigInt(count + 1), 8); // objects
    trailer.writeBigUInt64BE(0n, 16); // top object
    trailer.writeBigUInt64BE(
      BigInt(header.length + array.length + integers.length),
      24
    ); // where the offset table starts
    return Buffer.concat([header, array, integers, offsets, trailer]);
  }

  it("refuses a binary plist with more objects than a webloc needs", async function () {
    const bplist = require("bplist-parser");
    // A small plist still parses with the cap set (the converter sets it)
    expect(bplist.parseBuffer(plistWithObjects(3))[0]).toEqual([0, 0, 0]);
    expect(() => bplist.parseBuffer(plistWithObjects(40000))).toThrowError(
      /maxObjectCount/
    );

    // The converter treats it as not a binary plist and moves on
    const path = "/huge.webloc";
    await folder.write(this.blog.id, path, plistWithObjects(40000));
    const { err, result } = await read(this.blog, path);
    expect(err).toBeTruthy();
    expect(err.message).toEqual("Invalid webloc file");
    expect(result).toBeUndefined();
  });
});
