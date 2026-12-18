const establishSyncLock = require("../../../../sync/establishSyncLock");
const statusPath = require("../../../util/statusPath");
const storage = require("../../../../storage/folder");
const config = require("../../../../config");
const { handleSyncLockError, UPLOAD_LOCK } = require("../lock");
const stillConnected = require("./stillConnected");
const { handleRedisUnavailable } = require("../unavailable");
const {
  isRedisUnavailableError,
} = require("../../../../helper/redisUnavailable");
const shouldIgnoreFile = require("../../../util/shouldIgnoreFile");
const stampLastSync = require("./stampLastSync");
const reportPending = require("./reportPending");
const liveLag = require("../../util/liveLag");
const database = require("../../database");

// If Redis cannot take the update, take the file we just wrote back off the
// disk. The macserver will push it again, and the upload route would
// otherwise find it already current and never build the entry. Removing it,
// rather than restoring what was there, also lets a resync notice the change:
// the copy just written is newer than the file in iCloud, so a walk would
// keep it whenever the size matches (sync/util/localIsCurrent.js).
// modifiedTime is the file's mtime on the macserver (an ISO string), so the
// sync can log how long the change took to go live.
async function queueOrRollBack(blogID, folder, filePath, modifiedTime) {
  try {
    await folder.queue(filePath, {
      modified: modifiedTime,
      since: "icloud-mtime",
    });
  } catch (err) {
    if (isRedisUnavailableError(err)) await storage.remove(blogID, filePath);
    throw err;
  }
}

module.exports = async function (req, res) {
  try {
    const blogID = req.header("blogID");
    const filePath = Buffer.from(req.header("pathBase64"), "base64").toString(
      "utf8"
    );
    const modifiedTime = req.header("modifiedTime");
    const isPlaceholderUpload = req.header("x-placeholder") === "true";
    const originalSizeHeader = req.header("x-original-size");
    const originalSize = Number(originalSizeHeader);

    // Validate required headers
    if (!blogID || !filePath) {
      console.warn("Missing required headers: blogID or path");
      return res.status(400).send("Missing required headers: blogID or path");
    }

    if (shouldIgnoreFile(filePath)) {
      await reportPending(req, blogID);
      return res.sendStatus(204);
    }

    await stampLastSync(blogID);

    const incomingContents = isPlaceholderUpload
      ? Buffer.alloc(0)
      : Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(req.body);

    const isFileAlreadyCurrent = async () => {
      if (!(await storage.exists(blogID, filePath))) {
        return false;
      }

      // An earlier upload of this file wrote it but never built it (the
      // process died in between), so the same bytes still need building
      if (await database.isUploadPending(blogID, filePath)) return false;

      // An empty file is only a current placeholder if it is flagged as one,
      // and a placeholder is never current for a file's real bytes, even
      // when the file is now really empty
      const isPlaceholder = await storage.isPlaceholder(blogID, filePath);
      if (isPlaceholderUpload || isPlaceholder) {
        return isPlaceholderUpload && isPlaceholder;
      }

      const existingContents = await storage.read(blogID, filePath);
      return existingContents.equals(incomingContents);
    };

    console.log(
      `Uploading binary file for blogID: ${blogID}, path: ${filePath}`
    );

    if (await isFileAlreadyCurrent()) {
      await reportPending(req, blogID);
      return res
        .status(200)
        .send(`File already up to date for blogID: ${blogID}`);
    }

    // Establish sync lock to allow safe file operations
    const { done, folder } = await establishSyncLock(blogID, UPLOAD_LOCK);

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

        if (await isFileAlreadyCurrent()) {
          await reportPending(req, blogID);
          return res
            .status(200)
            .send(`File already up to date for blogID: ${blogID}`);
        }

        await database.markUploadPending(blogID, filePath);

        if (isPlaceholderUpload) {
          folder.status("Skipping " + statusPath(filePath) + " (too large)");

          await storage.writePlaceholder(blogID, filePath, {
            code: "SYNC_TOO_LARGE",
            size: Number.isFinite(originalSize) ? originalSize : undefined,
            limit: config.icloud.maxFileSize,
          });

          await queueOrRollBack(blogID, folder, filePath, modifiedTime);
          await database.clearUploadPending(blogID, filePath);
          folder.status("Building " + statusPath(filePath));
          await reportPending(req, blogID);

          console.warn(
            "Placeholder created for oversized source file at:",
            filePath,
            {
              blogID,
              filePath,
              originalSize,
              modifiedTime,
            }
          );

          return res
            .status(200)
            .send(
              `Placeholder created for oversized file for blogID: ${blogID}`
            );
        }

        folder.status("Downloading " + statusPath(filePath));

        // Ensure the directory exists and write the binary data to the file
        // Write the binary data (req.body is raw binary)
        await storage.write(blogID, filePath, incomingContents);

        // Call the folder's update method to register the file change
        await queueOrRollBack(blogID, folder, filePath, modifiedTime);
        await database.clearUploadPending(blogID, filePath);

        // Set the folder status to reflect the upload action
        folder.status("Building " + statusPath(filePath));
        // Measures how long Blot took to take the file, up to its being queued:
        // the build is separate, see sync/buildQueue.js (logged as "Built n").
        // This measures how long Blot took to take the file, up to its being
        // queued: the build comes after, from the build queue's alarm. A moved or copied-in folder's files keep their old mtimes, so
        // mtime-to-now isn't how late they are
        if (req.header("fromDirectoryWalk") !== "true")
          await liveLag.record(modifiedTime);

        console.log(`File successfully written to: ${filePath}`);
        await reportPending(req, blogID);
        res
          .status(200)
          .send(`File successfully uploaded for blogID: ${blogID}`);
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
        action: "upload",
      }) ||
      handleRedisUnavailable({
        err,
        res,
        blogID: req.header("blogID"),
        action: "upload",
      })
    ) {
      return;
    }

    console.error("Error in /upload:", err);
    res.status(500).send("Internal Server Error");
  }
};
