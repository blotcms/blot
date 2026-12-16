describe("dropbox client", function () {
  // Create test user and tmp directory
  require("./setup")();

  const blogFolder = require("../../../storage/folder");
  const write = require("../write");
  const sync = require("../sync");

  xit("syncs changes when the blog folder is moved", function (done) {
    const folder = this.folder;
    const newFolder =
      "/" + this.fake.random.word() + " " + this.fake.random.word();
    const client = this.client;
    const blog = this.blog;

    const path = this.fake.path(".txt");
    const contents = this.fake.file();
    const secondPath = this.fake.path(".txt");
    const secondContents = this.fake.file();

    write(blog.id, path, contents).then(function () {
      sync(blog)
        .then(
          () => null,
          (err) => err
        )
        .then(function (err) {
          if (err) return done.fail(err);

          client
            .filesMove({
              from_path: folder,
              to_path: newFolder,
              autorename: false,
            })
            .then(function () {
              write(blog.id, secondPath, secondContents).then(function () {
                sync(blog)
                  .then(
                    () => null,
                    (err) => err
                  )
                  .then(function (err) {
                    if (err) return done.fail(err);

                    Promise.all([
                      blogFolder.read(blog.id, path),
                      blogFolder.read(blog.id, secondPath),
                    ]).then(function (buffers) {
                      expect(buffers[0].toString("utf-8")).toEqual(contents);
                      expect(buffers[1].toString("utf-8")).toEqual(
                        secondContents
                      );

                      done();
                    }, done.fail);
                  });
              }, done.fail);
            })
            .catch(function (err) {
              done.fail(err);
            });
        });
    }, done.fail);
  });
});
