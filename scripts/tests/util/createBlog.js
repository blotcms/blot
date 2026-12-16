const Blog = require("../../../app/models/blog");
const randomString = require("./randomString");
const folder = require("../../../app/storage/folder");
const { promisify } = require("util");
const rebuild = require("../../../app/sync/rebuild");
const sync = require("../../../app/sync");
const checkEntry = require("./checkEntry");

// Blog.create() reads the owning user's `blogs` array, appends the new id,
// and writes it back with User.set() - a plain read-modify-write, not a
// retry-safe append. User.set()'s own compare-and-swap (see
// app/models/user/set.js) only guards against the *value* changing under
// it; every one of its internal retries still reinserts the same
// (increasingly stale) blogs array Blog.create computed once up front, so
// when many blogs are created concurrently under one user - as the corpus
// benchmark does (up to 1000) - that CAS can exhaust its 20 attempts and
// throw "User changed too frequently" (err.code "EAGAIN"). Retrying the
// whole create here, which re-reads the user's current blogs from scratch,
// clears that contention without having to throttle concurrency so low
// that building a 1000-site corpus blows the spec's own timeout.
const MAX_ATTEMPTS = 8;

module.exports = function (done) {
  const context = this;

  attempt(context, 0, done);
};

function attempt(context, attemptIndex, done) {
  Blog.create(context.user.uid, { handle: randomString(16) }).then(
    function (blog) {
      // The blog's folder is in the storage bucket, with no directory on disk.
      // A spec which still reaches for one fails here, rather than writing to
      // a path nothing reads.
      Object.defineProperty(context, "blogDirectory", {
        configurable: true,
        get: function () {
          throw new Error(
            "Blog folders are in the storage bucket: use storage/folder or global.test.folder, not this.blogDirectory"
          );
        },
      });

      context.blog = blog;

      context.blog.update = async (updates) => {
        await Blog.set(context.blog.id, updates);
      };

      context.blog.write = async ({ path, content }) => {
        await folder.write(context.blog.id, path, content);
      };

      context.blog.remove = async (path) => {
        await folder.remove(context.blog.id, path);
      };

      context.blog.rebuild = async (options = {}) =>
        await rebuild(context.blog.id, options);

      context.blog.check = async (entry) =>
        await promisify(checkEntry(context.blog.id))(entry);

      if (context.write === undefined) context.write = context.blog.write;

      if (context.remove === undefined) context.remove = context.blog.remove;

      // Syncs just the file written, as a client's change would. It used to
      // rebuild the whole folder, so a spec publishing n files built
      // n(n+1)/2 of them and ran past Jasmine's timeout on a busy runner.
      if (context.publish === undefined)
        context.publish = async ({ path, content }) => {
          await sync(context.blog.id, async (blogFolder) => {
            await context.blog.write({ path, content });
            await blogFolder.update(path);
          });
        };

      done(null);
    },
    function (err) {
      if (err.code === "EAGAIN" && attemptIndex < MAX_ATTEMPTS - 1) {
        return attempt(context, attemptIndex + 1, done);
      }

      // validate() (see app/models/blog/validate.js) fails with a plain
      // {field: message} errors object rather than an Error instance; any
      // other failure (e.g. Blog.create's User.set() call) is already a
      // proper Error and should be passed through as-is so its real message
      // (and stack) survives instead of being replaced with a blank
      // "Error: undefined".
      return done(err instanceof Error ? err : new Error(err.handle));
    }
  );
}
