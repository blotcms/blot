const eachLimit = require("../../app/helper/eachLimit");

// Calls a spec util, which takes a callback and reads this from its context
function callUtil(util, context) {
  return new Promise(function (resolve, reject) {
    util.call(context, function (err) {
      if (err) return reject(err);
      resolve();
    });
  });
}

module.exports = function registerGlobalTest() {
  global.test = {
    CheckEntry: require("./util/checkEntry"),
    SyncAndCheck: require("./util/syncAndCheck"),

    compareDir: require("./util/compareDir"),

    // Sets up and inspects a blog's folder, which is in the storage bucket
    folder: require("./util/folder"),

    fake: require("./util/fake"),

    user: function () {
      beforeEach(function (done) {
        require("./util/createUser").call(this, function (err) {
          done(err);
        });
      });

      afterEach(function (done) {
        require("./util/removeUser").call(this, function (err) {
          done(err);
        });
      });
    },

    server: require("./util/server"),

    site: require("./util/site"),

    templates: require("./util/templates"),

    timeout: function (ms) {
      let originalTimeout;
      let hasOriginalTimeout = false;

      beforeAll(function () {
        if (
          !globalThis.jasmine ||
          typeof globalThis.jasmine.DEFAULT_TIMEOUT_INTERVAL !== "number"
        ) {
          throw new Error(
            "test.timeout(ms) requires jasmine.DEFAULT_TIMEOUT_INTERVAL to be available."
          );
        }

        originalTimeout = globalThis.jasmine.DEFAULT_TIMEOUT_INTERVAL;
        hasOriginalTimeout = true;
        globalThis.jasmine.DEFAULT_TIMEOUT_INTERVAL = ms;
      });

      afterAll(function () {
        if (hasOriginalTimeout && globalThis.jasmine) {
          globalThis.jasmine.DEFAULT_TIMEOUT_INTERVAL = originalTimeout;
        }
      });
    },

    blogs: function (total, options = {}) {
      const skipTeardown = options.skipTeardown === true;

      beforeEach(require("./util/createUser"));
      if (!skipTeardown) afterEach(require("./util/removeUser"));

      beforeEach(async function () {
        const context = this;
        context.blogs = new Array(total);

        // Blog.create() reads the owning user's `blogs` array, appends the
        // new id, and writes it back (see app/models/blog/create.js). That
        // read-modify-write isn't safe against many concurrent writers on
        // the same user record: User.set()'s compare-and-swap (see
        // app/models/user/set.js) retries up to 20 times against a fresh
        // read of the user each time, but always reinserts the *same*
        // (increasingly stale) blogs array Blog.create computed once up
        // front, so heavy concurrency can exhaust those retries and throw
        // "User changed too frequently" - previously swallowed here (the
        // completion callback ignored its `err` and pushed `undefined`
        // anyway), which surfaced many calls later as a confusing
        // "Cannot read properties of undefined" once benchmark corpus runs
        // started creating hundreds of blogs per user. createBlog.js now
        // retries on that error with a fresh read, so contention just costs
        // a few retries rather than a crash - a concurrency cap of 10 fully
        // avoided the crash but was slow enough (with the corpus benchmark's
        // 1000 blogs) to blow the spec's own 20-minute timeout; 40 keeps
        // throughput up while createBlog.js's retries absorb the CAS
        // contention that shows up at this concurrency. Any failure that
        // does slip through still fails setup loudly instead of silently.
        await eachLimit(
          Array.from({ length: total }, (_, index) => index),
          40,
          async function (index) {
            const result = { user: context.user };
            await callUtil(require("./util/createBlog"), result);
            context.blogs[index] = result.blog;
          }
        );
      });

      if (!skipTeardown) {
        afterEach(async function () {
          const context = this;
          await Promise.all(
            this.blogs.map((blog) =>
              callUtil(require("./util/removeBlog"), {
                user: context.user,
                blog: blog,
              })
            )
          );
        });
      }
    },

    // { once: true } creates the user and blog once for the whole describe
    // (beforeAll/afterAll) instead of for every spec, for specs that only
    // read them.
    blog: function (options = {}) {
      const skipTeardown = options.skipTeardown === true;
      const before = options.once ? beforeAll : beforeEach;
      const after = options.once ? afterAll : afterEach;

      before(require("./util/createUser"));
      if (!skipTeardown) after(require("./util/removeUser"));

      before(require("./util/createBlog"));
      if (!skipTeardown) after(require("./util/removeBlog"));
    },

    tmp: function (options = {}) {
      const before = options.once ? beforeAll : beforeEach;
      const after = options.once ? afterAll : afterEach;

      before(require("./util/createTmpDir"));
      after(require("./util/removeTmpDir"));
    },
  };
};
