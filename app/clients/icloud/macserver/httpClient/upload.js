import { remoteServer, Authorization, maxFileSize } from "../config.js";
import clfdate from "../util/clfdate.js";
import fs from "fs-extra";
import * as brctl from "../brctl/index.js";
import { rootOf } from "../blogFolder.js";
import fetch from "./rateLimitedFetchWithRetriesAndTimeout.js";
import { isUnchanged, recordPushed } from "../pushedFiles.js";
import { fileVersion, diskMatches } from "../birdState.js";
import downloadBirdsVersion from "../downloadBirdsVersion.js";
import { join } from "path";
import { pushInTurn } from "../limiters.js";
import { pendingHeader } from "../pathOrder.js";

class FileTooLargeError extends Error {
  constructor({ path, size, maxFileSize, mtime }) {
    super(`File size exceeds maximum of ${maxFileSize} bytes`);
    this.name = "FileTooLargeError";
    this.code = "ERR_FILE_TOO_LARGE";
    this.path = path;
    this.size = size;
    this.maxFileSize = maxFileSize;
    this.mtime = mtime;
  }
}

// The file was moved or deleted between the watcher event and the upload. The
// matching unlink/rename event follows separately, so this is not a failure.
class FileMissingError extends Error {
  constructor(path) {
    super(`File no longer exists: ${path}`);
    this.name = "FileMissingError";
    this.code = "ERR_FILE_MISSING";
    this.path = path;
  }
}

const isMissingCode = (e) => e?.code === "ENOENT" || e?.code === "ENOTDIR";

// Once a file has been pushed its contents are in Blot and in iCloud, so the
// local copy is evicted: FileProvider applies a remote edit to a file that is
// not downloaded at once (a tenth of a second), but holds an edit to a
// downloaded file until it has fetched the new contents (up to tens of
// seconds). Best effort; a failure only means the next edit is slower.
const evictAfterPush = (filePath) => {
  brctl.evict(filePath).catch((error) => {
    console.warn(clfdate(), `Could not evict after push: ${filePath}`, error);
  });
};

// fromWalk: pushed by the walk of a directory that appeared (a folder moved
// or copied in), whose files keep their old mtimes, so Blot doesn't count
// mtime-to-now as sync delay (app/clients/icloud/util/liveLag.js). turn: the
// action's turn (pathOrder.js), to tell Blot how many changes are left.
export default async (blogID, path, { fromWalk = false, turn } = {}) => {
  // Input validation
  if (!blogID || typeof blogID !== "string") {
    console.error(clfdate(), "Invalid blogID for upload client request", {
      blogID,
      path,
    });
    throw new Error("Invalid blogID");
  }

  if (!path || typeof path !== "string") {
    console.error(clfdate(), "Invalid path for upload client request", {
      blogID,
      path,
    });
    throw new Error("Invalid path");
  }

  const filePath = join(rootOf(blogID), path);
  const pathBase64 = Buffer.from(path).toString("base64");

  console.log(clfdate(), `Preparing to upload file: ${filePath}`);

  const notifyOversizedFile = async (size, modifiedTime) => {
    console.error(
      clfdate(),
      `File size exceeds maximum for upload: ${filePath}`,
      { size, maxFileSize }
    );

    let response;
    try {
      response = await pushInTurn(blogID, () =>
        fetch(`${remoteServer}/upload`, {
          timeout: 60 * 1000,
          method: "POST",
          headers: {
            Authorization,
            blogID,
            pathBase64,
            modifiedTime,
            "x-placeholder": "true",
            "x-original-size": String(size),
            ...pendingHeader(turn),
          },
        })
      );
    } catch (error) {
      console.error(
        clfdate(),
        `Failed to record oversized file placeholder on remote server: ${filePath}`,
        error
      );
      throw error;
    }

    const text = await response.text();

    if (!response.ok) {
      console.error(
        clfdate(),
        `Placeholder upload failed with status ${response.status} for file: ${filePath}`,
        text
      );
      throw new Error(
        `Placeholder upload failed with status ${response.status}`
      );
    }
  };

  let preStat;
  try {
    preStat = await fs.stat(filePath);
  } catch (e) {
    if (isMissingCode(e)) throw new FileMissingError(path);
    console.error(
      clfdate(),
      `Failed to stat file before upload: ${filePath}`,
      e
    );
    throw new Error(`Stat failed: ${e.message}`, { cause: e });
  }

  // Checked before the download: an evicted file is reported as changed each
  // time iCloud evicts or re-materialises it, and downloading it to find out
  // nothing changed is what can time out.
  // Unless bird already has a newer version: the event can fire before
  // FileProvider has updated the file, which then still looks unchanged
  if (isUnchanged(blogID, path, preStat)) {
    const version = await fileVersion(blogID, path);
    if (!version || diskMatches(version, preStat)) {
      console.log(
        clfdate(),
        `Skipping upload: unchanged since last push: ${filePath}`
      );
      return;
    }
    console.log(
      clfdate(),
      `Disk unchanged since last push but bird has a newer version: ${filePath}`
    );
  }

  if (preStat.size > maxFileSize) {
    const modifiedTime = preStat.mtime.toISOString();

    await notifyOversizedFile(preStat.size, modifiedTime);
    recordPushed(blogID, path, preStat);

    throw new FileTooLargeError({
      path,
      size: preStat.size,
      maxFileSize,
      mtime: modifiedTime,
    });
  }

  // Download and check file
  let stat;
  try {
    stat = await downloadBirdsVersion(blogID, path, filePath);
  } catch (e) {
    // brctl reports a vanished file as a generic command failure with no code
    if (isMissingCode(e) || !(await fs.pathExists(filePath))) {
      throw new FileMissingError(path);
    }
    console.error(
      clfdate(),
      `Failed to download file before upload: ${filePath}`,
      e
    );
    throw new Error(`Download failed: ${e.message}`, { cause: e });
  }

  if (stat.size > maxFileSize) {
    const modifiedTime = stat.mtime.toISOString();

    await notifyOversizedFile(stat.size, modifiedTime);
    recordPushed(blogID, path, stat);

    throw new FileTooLargeError({
      path,
      size: stat.size,
      maxFileSize,
      mtime: modifiedTime,
    });
  }

  const modifiedTime = stat.mtime.toISOString();

  // Read in its turn to push, so a blog holds one file in memory however
  // many it is downloading. Beware: if you try and rewrite this to use streams
  // you also have to update rateLimitedFetchWithRetriesAndTimeout to re-create
  // the stream correctly for subsequent retries otherwise the stream will be
  // in a bad state and will not work correctly
  const response = await pushInTurn(blogID, async () => {
    console.log(clfdate(), `Reading file into memory: ${filePath}`);

    let fileBuffer;
    try {
      fileBuffer = await fs.readFile(filePath);
    } catch (error) {
      if (isMissingCode(error)) throw new FileMissingError(path);
      console.error(
        clfdate(),
        `Failed to read file for upload: ${filePath}`,
        error
      );
      throw new Error(`Failed to read file: ${error.message}`, {
        cause: error,
      });
    }

    // The file changed between the download and its turn: retried from the
    // start (see withRetries in watcher/actions.js), which downloads it again
    if (fileBuffer.length !== stat.size) {
      throw new Error(
        `File changed while waiting to push: ${filePath} (${stat.size} bytes downloaded, ${fileBuffer.length} read)`
      );
    }

    console.log(
      clfdate(),
      `Issuing HTTP /upload request to remote server: ${path}`
    );

    try {
      return await fetch(`${remoteServer}/upload`, {
        // we use a larger timeout for uploads since they involve building a potentially expensive entry
        // even if the upload itself is fast
        timeout: 60 * 1000,
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          Authorization,
          blogID,
          pathBase64,
          modifiedTime,
          ...(fromWalk && { fromDirectoryWalk: "true" }),
          ...pendingHeader(turn),
        },
        body: fileBuffer,
      });
    } catch (error) {
      console.error(
        clfdate(),
        `Failed to upload file to remote server: ${filePath}`,
        error
      );
      throw error;
    }
  });

  const text = await response.text();

  if (!response.ok) {
    console.error(
      clfdate(),
      `Upload failed with status ${response.status} for file: ${filePath}`,
      text
    );
    throw new Error(`Upload failed with status ${response.status}`);
  }

  recordPushed(blogID, path, stat);
  console.log(clfdate(), "Upload successful:", text);
  evictAfterPush(filePath);
};
