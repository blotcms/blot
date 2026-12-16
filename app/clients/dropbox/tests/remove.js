describe("dropbox client", function () {
  // Create test user and tmp directory
  require("./setup")();

  const folder = require("../../../storage/folder");
  const write = require("../write");
  const remove = require("../remove");

  beforeEach(function () {
    this.path = this.fake.path(".txt");
  });

  afterEach(async function () {
    expect(await folder.exists(this.blog.id, this.path)).toEqual(false);

    let res;

    try {
      res = await this.client.filesGetMetadata({
        path: this.folder + this.path,
        include_deleted: true,
      });
    } catch (err) {
      if (err && err.status === 409) return;
      throw new Error(err, { cause: err });
    }

    // Verify file no longer exists on Dropbox
    expect(res[".tag"]).toEqual("deleted");
  });

  xit("does not return an error when you remove a non-existent file", async function () {
    await remove(this.blog.id, this.path);
  });

  xit("does not return an error when you remove a file which exists on Dropbox but not on Blot", async function () {
    const path = this.path;
    const blog = this.blog;
    const contents = this.fake.file();

    await write(blog.id, path, contents);
    await folder.remove(blog.id, path);
    await remove(blog.id, path);
  });

  xit("does not return an error when you remove a file which exists on Blot but not on Dropbox", async function () {
    const blog = this.blog;
    const path = this.path;

    await folder.write(blog.id, path, this.fake.file());
    await remove(blog.id, path);
  });

  xit("removes a file", async function () {
    const contents = this.fake.file();
    const blog = this.blog;
    const path = this.path;

    await write(blog.id, path, contents);
    await remove(blog.id, path);
  });
});
