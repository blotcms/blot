const folder = require("../../../../storage/folder");
const extractBibAndCSL = require("../extractBibAndCSL");
const extractMetadata = require("../../../metadata");

// Resolves to { err, bib, csl }
async function extract(blog, path, metadata) {
  try {
    const [bib, csl] = await extractBibAndCSL(blog, path, metadata);
    return { err: null, bib, csl };
  } catch (err) {
    return { err, bib: undefined, csl: undefined };
  }
}

describe("markdown converter bib/csl extractor", function () {
  global.test.blog();

  // The extractor hands back the local paths pandoc is to read, which are
  // where the folder's files are cached
  const local = (blog, path) => folder.ensureLocal(blog.id, path);

  it("extracts a bib and csl", async function () {
    const path = "/Hello.txt";
    const text = `CSL: hey.csl\nBibliography: you.bib`;
    const metadata = extractMetadata(text).metadata;
    await test.folder.writeFiles(this.blog.id, {
      "/hey.csl": "Hey",
      "/you.bib": "Hey",
    });
    const { err, bib, csl } = await extract(this.blog, path, metadata);
    if (err) throw err;
    expect(bib).toEqual(await local(this.blog, "/you.bib"));
    expect(csl).toEqual(await local(this.blog, "/hey.csl"));
  });

  it("only extracts a bib and csl whose files exist", async function () {
    const path = "/Hello.txt";
    const text = `CSL: hey.csl\nBibliography: you.bib`;
    const metadata = extractMetadata(text).metadata;
    await test.folder.writeFiles(this.blog.id, { "/you.bib": "Hey" });
    const { err, bib, csl } = await extract(this.blog, path, metadata);
    if (err) throw err;
    expect(bib).toEqual(await local(this.blog, "/you.bib"));
    expect(csl).toEqual("");
  });

  it("resolves a relative bib and csl", async function () {
    const path = "/Hello/world.txt";
    const text = `CSL: ../hEY.csl\nBibliography: yOu.bib`;
    const metadata = extractMetadata(text).metadata;

    await test.folder.writeFiles(this.blog.id, {
      "/Hello/you.bib": "Hey",
      "/hey.csl": "Hey",
    });
    const { err, bib, csl } = await extract(this.blog, path, metadata);
    if (err) throw err;
    expect(bib).toEqual(await local(this.blog, "/Hello/you.bib"));
    expect(csl).toEqual(await local(this.blog, "/hey.csl"));
  });

  it("resolves an absolute bib and csl", async function () {
    const path = "/Hello/yOu/World.txt";
    const text = `CSL: /Hello/hEY.csl\nBibliography: /yOu.bib`;
    const metadata = extractMetadata(text).metadata;

    await test.folder.writeFiles(this.blog.id, {
      "/you.bib": "Hey",
      "/Hello/hey.csl": "Hey",
    });
    const { err, bib, csl } = await extract(this.blog, path, metadata);
    if (err) throw err;
    expect(bib).toEqual(await local(this.blog, "/you.bib"));
    expect(csl).toEqual(await local(this.blog, "/Hello/hey.csl"));
  });
});
