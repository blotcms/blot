const fs = require("fs-extra");
const tempDir = require("../../../helper/tempDir")();
const client = require("../../../models/client");
const { join } = require("path");
const { ZipArchive } = require("archiver");
const lifecycle = require("./lifecycle");

async function logFailure(message, promise) {
  try {
    await promise;
  } catch (err) {
    console.error(message, err);
  }
}

module.exports = ({ blogID, label, destination = { type: "zip" } }) => {
  // Keep the existing label/timestamp parser compatible while avoiding same-tick collisions.
  const importID =
    label +
    "-" +
    Date.now() +
    "." +
    require("crypto").randomBytes(12).toString("hex");
  const importDirectory = join(tempDir, "import", blogID, importID);
  const outputDirectory = join(importDirectory, "output");
  fs.ensureDirSync(outputDirectory);
  // Where the files go once the ZIP is made (destination.js, place.js)
  fs.outputJsonSync(join(importDirectory, "destination.json"), destination);
  const toFolder = destination.type === "folder";
  const state = lifecycle.create(importDirectory);
  let statuses = Promise.resolve();

  function status(message) {
    // Progress must not overwrite a terminal cancellation status.
    if (state.signal.aborted && message !== "Cancelled" && message !== "Failed")
      return;
    // Recover from any prior write failure before chaining the next one, so a
    // single rejected write (e.g. ENOSPC) can't permanently stop status.txt
    // from ever being updated again for the rest of this job.
    statuses = statuses
      .catch(() => {})
      .then(() => fs.outputFile(join(importDirectory, "status.txt"), message));
    logFailure("Failed to write import status", statuses);
    logFailure(
      "Failed to publish import status",
      client.publish(
        "import:status:" + blogID,
        JSON.stringify({ status: message, importID })
      )
    );
    return statuses;
  }

  async function finish() {
    state.check();
    let identifier;
    try {
      identifier = await fs.readFile(
        join(importDirectory, "identifier.txt"),
        "utf8"
      );
    } catch (_) {
      identifier = importID;
    }
    state.check();
    // Expose the archive only once its output stream has closed successfully.
    const temporary = join(importDirectory, "result.zip.part");
    await new Promise((resolve, reject) => {
      const archive = new ZipArchive();
      const output = fs.createWriteStream(temporary);
      let error;
      const fail = (err) => {
        if (error) return;
        error = err;
        archive.abort();
        output.destroy();
      };
      const abort = () => fail(lifecycle.cancelled());
      state.signal.addEventListener("abort", abort, { once: true });
      archive.on("error", fail);
      output.on("error", fail);
      output.on("close", () => {
        state.signal.removeEventListener("abort", abort);
        error ? reject(error) : resolve();
      });
      archive.pipe(output);
      archive.directory(outputDirectory, identifier);
      if (state.signal.aborted) return abort();
      archive.finalize().catch(fail);
    });
    state.check();
    await fs.move(temporary, join(importDirectory, "result.zip"), {
      overwrite: true,
    });
    state.check();
    if (!toFolder) return status("Finished");
    // Running until place.js takes over: a process killed in between leaves
    // a running placement with no lease, which the list shows as stopped
    await fs.outputJson(join(importDirectory, "placement.json"), {
      path: destination.path,
      state: "running",
    });
    await status("Adding to " + destination.path);
  }

  // Own the complete worker lifetime, including its archive and cleanup. Async
  // context carries cancellation into the asset pipelines.
  async function run(worker) {
    const finished = await state.run(async () => {
      try {
        state.check();
        await worker();
        await finish();
        state.check();
        return true;
      } catch (error) {
        // A replaced owner must not erase or publish over another worker.
        if (!state.ownsLease()) return;
        const wasCancelled = fs.existsSync(
          join(importDirectory, "cancelled.txt")
        );
        await fs.remove(outputDirectory);
        await fs.remove(join(importDirectory, "result.zip.part"));
        await fs.remove(join(importDirectory, "result.zip"));
        if (!wasCancelled)
          await fs.outputFile(
            join(importDirectory, "error.txt"),
            error.message
          );
        await status(wasCancelled ? "Cancelled" : "Failed");
      } finally {
        state.dispose();
        await Promise.all(
          Array.from(state.assets, (directory) => fs.remove(directory))
        );
        if (state.ownsLease()) {
          await fs.remove(state.stagingDirectory);
          await fs.remove(join(importDirectory, "running.txt"));
        }
      }
    });

    // Under a lease of its own, once the import's has gone, so a failure
    // adding the files never touches the ZIP
    if (finished && toFolder) {
      const place = require("./place");
      try {
        const blog = await require("../../../models/blog").get({ id: blogID });
        if (!blog) throw new place.PlaceError("The site was deleted");
        await place.place({ blog, importDirectory, importID, destination });
      } catch (error) {
        // place() records its own failures once it has started; this is one
        // from before it could (the import cancelled in between, say)
        if (!(error instanceof place.PlaceError)) throw error;
        // Deleted in the moment between the two leases: leave nothing behind
        if (!(await fs.pathExists(join(importDirectory, "result.zip")))) return;
        await fs.outputJson(join(importDirectory, "placement.json"), {
          path: destination.path,
          state: "failed",
          error: error.message,
        });
        await status("Couldn't add to " + destination.path);
      }
    }
  }

  return { importID, run, finish, outputDirectory, importDirectory, status };
};
