const establishSyncLock = require("../../../../sync/establishSyncLock");
const statusPath = require("../../../util/statusPath");
const storage = require("../../../../storage/folder");
const { handleSyncLockError, QUICK_LOCK } = require("../lock");
const stillConnected = require("./stillConnected");
const { handleRedisUnavailable } = require("../unavailable");
const {
  isRedisUnavailableError,
} = require("../../../../helper/redisUnavailable");
const shouldIgnoreFile = require("../../../util/shouldIgnoreFile");
const stampLastSync = require("./stampLastSync");
const reportPending = require("./reportPending");

module.exports = async function (req, res) {
  try {
    const blogID = req.header("blogID");
    const dirPath = Buffer.from(req.header("pathBase64"), "base64").toString(
      "utf8"
    );

    // Validate required headers
    if (!blogID || !dirPath) {
      return res.status(400).send("Missing required headers: blogID or path");
    }

    if (shouldIgnoreFile(dirPath)) {
      await reportPending(req, blogID);
      return res.sendStatus(204);
    }

    await stampLastSync(blogID);

    console.log(`Creating directory for blogID: ${blogID}, path: ${dirPath}`);

    const directoryExists = await storage.exists(blogID, dirPath);

    if (directoryExists) {
      console.log(`Directory already exists at: ${dirPath}`);
      await reportPending(req, blogID);
      return res
        .status(200)
        .set("directory-created", "false")
        .send("Directory already exists");
    }

    // Establish sync lock to allow safe file operations
    const { done, folder } = await establishSyncLock(blogID, QUICK_LOCK);

    try {
      // Inside run, a write to the folder throws once a disconnect has
      // stopped this request (sync/seize.js)
      return await folder.run(async () => {
        if (!(await stillConnected(blogID))) {
          console.log(`Not syncing ${blogID}: disconnected while waiting`);
          return res
            .status(410)
            .send("Blog is deleted, disabled or not on iCloud");
        }

        const directoryExistsInLock = await storage.exists(blogID, dirPath);

        console.log(`Creating directory at: ${dirPath}`);

        if (!directoryExistsInLock) {
          // Ensure the directory exists
          await storage.mkdir(blogID, dirPath); // Creates the directory if it does not exist

          // Call the folder's update method to register the directory creation.
          // If Redis cannot take it, remove the directory again: the macserver
          // will ask again, and would be told it already exists.
          try {
            await folder.queue(dirPath);
          } catch (err) {
            if (isRedisUnavailableError(err))
              await storage.rmdir(blogID, dirPath).catch(() => {});
            throw err;
          }

          // Set the folder status to reflect the mkdir action
          folder.status("Creating folder " + statusPath(dirPath));
        }

        console.log(`Directory successfully created: ${dirPath}`);
        await reportPending(req, blogID);
        res
          .status(200)
          .set("directory-created", String(!directoryExistsInLock))
          .send(`Directory successfully created for blogID: ${blogID}`);
      });
    } finally {
      // Release the sync lock
      await done().catch((err) => console.error("Error releasing lock:", err));
    }
  } catch (err) {
    if (
      handleSyncLockError({
        err,
        res,
        blogID: req.header("blogID"),
        action: "mkdir",
      }) ||
      handleRedisUnavailable({
        err,
        res,
        blogID: req.header("blogID"),
        action: "mkdir",
      })
    ) {
      return;
    }

    console.error("Error in /mkdir:", err);
    res.status(500).send("Internal Server Error");
  }
};
