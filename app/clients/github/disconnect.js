const Blog = require("../../models/blog");
const seize = require("../../sync/seize");
const placeholders = require("../util/placeholders");
const database = require("./database");
const hashes = require("./util/hashes");

// Disconnects a site from GitHub: takes the folder lock from any running
// sync, drops the site's saved state (the record, its claim on the
// repository and its index entries, which hold the person's tokens too) and
// removes placeholders. It never uninstalls the App or touches the
// repository; people do that on GitHub. Works when the record is missing or
// half-made, as after a setup that never finished.
module.exports = async function disconnect(blogID) {
  await seize(
    blogID,
    async function () {
      await Blog.set(blogID, { client: "" });
      await database.drop(blogID);
      // Only a cache: a failure must not stop the disconnect
      await hashes
        .drop(blogID)
        .catch((err) => console.error("GitHub: dropping hashes", err));
    },
    { reason: "disconnect" }
  );

  // Their bytes are only on GitHub, which can no longer be reached. After
  // the seize: removeAtDisconnect takes the lock itself.
  await placeholders.removeAtDisconnect(blogID);
};
