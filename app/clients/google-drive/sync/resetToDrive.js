const folder = require("../../../storage/folder");
const { join } = require("path");
const clfdate = require("../../../helper/clfdate");
const database = require("../database");
const localState = require("../util/localState");
const createDriveClient = require("../serviceAccount/createDriveClient");
const CheckWeCanContinue = require("../util/checkWeCanContinue");
const driveReaddir = require("./util/driveReaddir");
const localReaddir = require("./util/localReaddir");
const shouldIgnoreFile = require("../../util/shouldIgnoreFile");
const statusPath = require("../../util/statusPath");

const truncateToSecond = require("./util/truncateToSecond");

// A remote id with a trustworthy stored modifiedTime is compared against
// that; an id we've never recorded (or don't yet know about) falls back to
// comparing the local file's mtime, matching the previous behaviour.
// Trust the applied record only while the local file is unchanged since
// Blot wrote it (util/localState.js); otherwise fall back to the local mtime.
// entry is the file's listing from localReaddir.
const isRemoteModifiedTimeCurrent = async (
  blogID,
  path,
  priorModifiedTimeById,
  id,
  remoteModifiedTime,
  entry
) => {
  const applied = priorModifiedTimeById.get(id);
  return applied && (await localState.unchanged(blogID, path, applied, entry))
    ? truncateToSecond(applied.modifiedTime) ===
        truncateToSecond(remoteModifiedTime)
    : truncateToSecond(entry.modifiedTime) ===
        truncateToSecond(remoteModifiedTime);
};

module.exports = async (blogID, publish, options = {}) => {
  if (!publish)
    publish = (...args) => {
      console.log(clfdate() + " Google Drive:", args.join(" "));
    };

  const account = await database.blog.get(blogID);
  const { folderId, serviceAccountId } = account;
  // options.signal is the folder lock's (routes/setup.js): once a disconnect
  // aborts it (sync/seize.js), uploads in flight are cut off and the copy
  // stops at its next step
  const { signal } = options;
  const drive = await createDriveClient(serviceAccountId, { signal });
  const checkWeCanContinue = CheckWeCanContinue(blogID, account, signal);
  const { reset, set, getAllApplied } = database.folder(folderId, blogID);

  // .gdoc files have no md5Checksum, so we fall back to comparing
  // modifiedTime. Snapshot the applied modifiedTimes before reset() below
  // wipes them; ids without one fall back to the local mtime.
  const priorModifiedTimeById = await getAllApplied();

  const progress = options.publishSyncProgress
    ? {
        current: 0,
        total: await countTransferItems(
          drive,
          blogID,
          "/",
          folderId,
          priorModifiedTimeById
        ),
      }
    : null;

  // reset db.folder state
  await reset();

  let skippedPlaceholders = 0;

  const walk = async (dir, dirId) => {
    if (!progress) publish("Syncing");

    const [remoteContents, localContents] = await Promise.all([
      driveReaddir(drive, dirId),
      localReaddir(blogID, dir),
    ]);

    // Since we reset the database of file ids
    // we need to restore this now
    await set(dirId, dir);

    for (const { name, id } of remoteContents) {
      if (!localContents.find((item) => item.name === name)) {
        await checkWeCanContinue();
        publish("Removing", statusPath(join(dir, name)));
        await drive.files.delete({ fileId: id, supportsAllDrives: true });
      }
    }

    for (const entry of localContents) {
      const { name, isDirectory, size } = entry;
      const path = join(dir, name);

      if (shouldIgnoreFile(path)) continue;

      const existsOnRemote = remoteContents.find((f) => f.name === name);

      if (isDirectory) {
        let pathId;

        if (
          existsOnRemote &&
          existsOnRemote.mimeType !== "application/vnd.google-apps.folder"
        ) {
          await checkWeCanContinue();
          publish("Removing", statusPath(path));
          await drive.files.delete({
            fileId: existsOnRemote.id,
            supportsAllDrives: true,
          });
          publishTransferStatus(progress, publish, "Creating folder", path);
          pathId = await mkdir(drive, dirId, name);
        } else if (existsOnRemote && existsOnRemote.id) {
          pathId = existsOnRemote.id;
        } else {
          await checkWeCanContinue();
          publishTransferStatus(progress, publish, "Creating folder", path);
          pathId = await mkdir(drive, dirId, name);
        }

        await walk(path, pathId);
      } else {
        // An empty file may be a placeholder Blot wrote for a file it could
        // not download (an oversized file or a Google App file). Its bytes
        // aren't the file's, so it is never uploaded. A file which really is
        // empty is uploaded, unless Drive already has a file there which
        // isn't empty (a Google App file lists no size): an empty file never
        // overwrites one.
        if (size === 0) {
          if (await folder.isPlaceholder(blogID, path)) {
            console.log(
              clfdate() + " Google Drive: Skipping placeholder",
              blogID,
              path
            );
            skippedPlaceholders += 1;
            publishTransferStatus(
              progress,
              publish,
              "Skipping",
              path,
              "placeholder"
            );
            continue;
          }

          if (
            existsOnRemote &&
            existsOnRemote.mimeType !== "application/vnd.google-apps.folder" &&
            Number(existsOnRemote.size) !== 0
          ) {
            console.log(
              clfdate() +
                " Google Drive: Not overwriting a file on Drive with an empty one",
              blogID,
              path
            );
            publishTransferStatus(progress, publish, "Syncing", path);
            continue;
          }
        }

        // These do not have a md5Checksum so we fall
        // back to using the modifiedTime
        const isGoogleAppFile = name.endsWith(".gdoc");

        const identicalOnRemote =
          existsOnRemote &&
          (isGoogleAppFile
            ? await isRemoteModifiedTimeCurrent(
                blogID,
                path,
                priorModifiedTimeById,
                existsOnRemote.id,
                existsOnRemote.modifiedTime,
                entry
              )
            : existsOnRemote.size === size);

        if (existsOnRemote && !identicalOnRemote) {
          await checkWeCanContinue();
          publishTransferStatus(progress, publish, "Uploading", path);
          await set(existsOnRemote.id, path);
          await drive.files.update({
            fileId: existsOnRemote.id,
            supportsAllDrives: true,
            media: {
              body: folder.createReadStream(blogID, path),
            },
          });
        } else if (existsOnRemote) {
          // Already on Drive: a setup that was interrupted part way and run
          // again (routes/setup.js) finds the files it copied the first time.
          // reset() above dropped their mapping, so record it again.
          await set(existsOnRemote.id, path);
        } else {
          await checkWeCanContinue();
          publishTransferStatus(progress, publish, "Uploading", path);
          const { data } = await drive.files.create({
            resource: {
              name,
              parents: [dirId],
            },
            supportsAllDrives: true,
            media: {
              body: folder.createReadStream(blogID, path),
            },
            fields: "id",
          });
          await set(data.id, path);
        }
      }
    }
  };

  await walk("/", folderId);

  if (skippedPlaceholders > 0) {
    publish(
      "Skipped " +
        skippedPlaceholders +
        " placeholder" +
        (skippedPlaceholders === 1 ? "" : "s") +
        " for files Blot could not download"
    );
  }
};

const mkdir = async (drive, parentId, name) => {
  const res = await drive.files.create({
    resource: {
      name,
      parents: [parentId],
      mimeType: "application/vnd.google-apps.folder",
    },
    supportsAllDrives: true,
    fields: "id, name",
  });

  return res.data.id;
};

const countTransferItems = async (
  drive,
  blogID,
  dir,
  dirId,
  priorModifiedTimeById
) => {
  let count = 0;

  const [remoteContents, localContents] = await Promise.all([
    driveReaddir(drive, dirId),
    localReaddir(blogID, dir),
  ]);

  for (const entry of localContents) {
    const { name, isDirectory, size } = entry;
    const path = join(dir, name);

    if (shouldIgnoreFile(path)) continue;

    const existsOnRemote = remoteContents.find((f) => f.name === name);

    if (isDirectory) {
      if (
        existsOnRemote &&
        existsOnRemote.mimeType === "application/vnd.google-apps.folder" &&
        existsOnRemote.id
      ) {
        count += await countTransferItems(
          drive,
          blogID,
          path,
          existsOnRemote.id,
          priorModifiedTimeById
        );
      } else {
        count += 1;
        count += await countLocalItems(blogID, path);
      }

      continue;
    }

    const isGoogleAppFile = name.endsWith(".gdoc");
    const identicalOnRemote =
      existsOnRemote &&
      (isGoogleAppFile
        ? await isRemoteModifiedTimeCurrent(
            blogID,
            path,
            priorModifiedTimeById,
            existsOnRemote.id,
            existsOnRemote.modifiedTime,
            entry
          )
        : existsOnRemote.size === size);

    if (!existsOnRemote || !identicalOnRemote) count += 1;
  }

  return count;
};

const countLocalItems = async (blogID, dir) => {
  let count = 0;
  const localContents = await localReaddir(blogID, dir);

  for (const { name, isDirectory } of localContents) {
    const path = join(dir, name);

    if (shouldIgnoreFile(path)) continue;

    count += 1;

    if (isDirectory) {
      count += await countLocalItems(blogID, path);
    }
  }

  return count;
};

// A file being copied to Drive: with a count the message is always
// "Uploading", as the pill shows only that and the count. Without one it is
// message and path ("Skipping /a.png (placeholder)"), or just "Syncing" for a
// file that is left as it is.
const publishTransferStatus = (progress, publish, message, path, reason) => {
  if (!progress) {
    if (message === "Syncing") publish(message);
    else publish(message, statusPath(path) + (reason ? ` (${reason})` : ""));
    return;
  }

  progress.current += 1;
  publish(
    `(${progress.current}/${progress.total}) Uploading ${statusPath(path)}`
  );
};
