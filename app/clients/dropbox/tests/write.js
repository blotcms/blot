describe("dropbox client", function () {
  // Create test user and tmp directory
  require("./setup")();

  const folder = require("../../../storage/folder");
  const write = require("../write");

  beforeEach(function () {
    this.path = this.fake.path(".txt");
    this.path = this.fake.path(".txt");
    this.contents = this.fake.file();
  });

  afterEach(async function () {
    const contents = this.contents;
    expect(
      (await folder.read(this.blog.id, this.path)).toString("utf-8")
    ).toEqual(contents);

    let res;

    try {
      res = await this.client.filesDownload({ path: this.folder + this.path });
    } catch (err) {
      throw new Error(err, { cause: err });
    }

    // Check file exists in blog directory in Dropbox
    expect(res.fileBinary.toString("utf-8")).toEqual(contents);
  });

  xit("writes a file", async function () {
    await write(this.blog.id, this.path, this.contents);
  });
});
