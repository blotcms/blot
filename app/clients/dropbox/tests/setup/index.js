module.exports = function setup(options) {
  options = options || {};
  const database = require("clients/dropbox/database");
  const Blog = require("models/blog");
  const server = require("./server");
  const createFolder = require("./createFolder");
  const createClient = require("clients/dropbox/util/createClient");

  // Increase individual spec timeout to 60 seconds
  global.test.timeout(60 * 1000);

  global.test.blog();

  // Sets up a temporary tmp folder and cleans it up after
  global.test.tmp();

  // Set up a clean server for each test
  beforeEach(server.start);
  afterEach(server.close);

  // Allows us to check if a blog has finished syncing...
  beforeEach(function () {
    const port = this.server.port;
    const blogID = this.blog.id;

    this.afterSync = function (callback) {
      const http = require("http");
      const url = require("url").format({
        protocol: "http",
        hostname: "localhost",
        port: port,
        pathname: "/clients/dropbox/webhook/syncs-finished/" + blogID,
      });

      http.get(url, function check(res) {
        let response = "";
        res.setEncoding("utf8");
        res.on("data", function (chunk) {
          response += chunk;
        });
        res.on("end", function () {
          if (response === "true") {
            callback(null);
          } else {
            http.get(url, check);
          }
        });
      });
    };
  });

  // Expose methods for creating fake files, paths, etc.
  beforeEach(function () {
    this.fake = global.test.fake;
  });

  // Create fake dropbox account
  beforeEach(async function () {
    const email = this.fake.internet.email();
    const blogID = this.blog.id;
    const account = {
      account_id: process.env.BLOT_DROPBOX_TEST_ACCOUNT_ID,
      access_token: process.env.BLOT_DROPBOX_TEST_ACCOUNT_APP_TOKEN,
      refresh_token: "",
      email: email,
      error_code: 0,
      last_sync: Date.now(),
      full_access: false,
      folder: "",
      folder_id: "",
      cursor: "",
    };

    this.account = account;

    await Blog.set(blogID, { client: "dropbox" });
    await database.set(blogID, account);
  });

  // Expose methods for creating fake files, paths, etc.
  beforeEach(async function () {
    const { error, client } = await createClient(this.blog.id);
    if (error) throw error;
    this.client = client;
  });

  // Create a 'blog folder' for the tests to run against. Why
  // not just use entire Dropbox folder? We hit 429 too many
  // write operation errors for some dumb reason...
  beforeEach(function (done) {
    createFolder(this.client, options, (err, folder, folderID) => {
      if (err) return done(err);

      this.folder = folder || "";
      this.folderID = folderID || "";

      database.set(this.blog.id, { folder, folderID }).then(() => done(), done);
    });
  });

  // Remove fake account
  afterEach(async function () {
    await database.drop(this.blog.id);
  });

  beforeEach(function () {
    const Webhook = require("./webhook");
    const accountID = process.env.BLOT_DROPBOX_TEST_ACCOUNT_ID;
    const webhook = new Webhook(
      process.env.BLOT_DROPBOX_APP_SECRET,
      this.server.baseUrl + "/webhook"
    );

    this.webhook = function (callback) {
      webhook.notify(accountID, callback);
    };
  });

  if (options.root) beforeEach(require("./emptyFolder"));
};
