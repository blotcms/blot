const config = require("config");
const { join, dirname, basename, extname } = require("path");
const fs = require("fs-extra");
const sharp = require("sharp");
const chokidar = require("chokidar");
const html = require("./html");
const favicon = require("./favicon");
const recursiveReadDir = require("../../helper/recursiveReadDirSync");
const clfdate = require("helper/clfdate");
const fingerprintFiles = require("helper/fingerprintFiles");

const SOURCE_DIRECTORY = join(__dirname, "../../views");
const DESTINATION_DIRECTORY = config.views_directory;

// templates.js renders its output from this directory as well as
// SOURCE_DIRECTORY (see templatesSourceDirectory in templates.js). It must
// be part of the fingerprint below, or a change here goes undetected and
// the build is skipped on top of it.
const TEMPLATES_SOURCE_DIRECTORY = join(__dirname, "../../templates/source");

const buildCSS = require("./css")({
  source: SOURCE_DIRECTORY,
  destination: DESTINATION_DIRECTORY,
});
const buildJS = require("./js")({
  source: SOURCE_DIRECTORY,
  destination: DESTINATION_DIRECTORY,
});
const buildFolderWindows = require("./folder-windows")({
  destination: DESTINATION_DIRECTORY,
});
const buildHomeToolsSprite = require("./home-tools-sprite")({
  source: SOURCE_DIRECTORY,
  destination: DESTINATION_DIRECTORY,
});

const zip = require("templates/demo/zip");
const tools = require("./tools");
const templates = require("./templates");
const generateThumbnail = require("./generate-thumbnail");
const featuredAvatar = require("./featured-avatar");

// The longer side of the video thumbnail's photos, in px
const HOME_VIDEO_ICON = 80;
// The width of the larger copies the thumbnail's site shows, in px
const HOME_VIDEO_LARGE = 640;

// The template screenshots' copies, 0-<width>.webp (0-card.webp at 840) and
// 0-<width>.avif. The cards show at 90 to 430px wide and use up to 840; the
// template's page shows it at about half the window's width, up to 1600
const CARD_WIDTHS = [240, 360, 480, 640];
const PAGE_WIDTHS = [1200, 1600];
const AVIF_WIDTHS = [...CARD_WIDTHS, 840, ...PAGE_WIDTHS];
const gitCommits = require("../tools/git-commits").build;
const prerender = require("../prerender");

// Build fingerprint (development only).
//
// The generated views stay on disk between restarts, so a restart whose
// sources are unchanged has nothing to build. Each build records a fingerprint
// of its inputs beside its output, and the next one skips the work when it
// matches. It lives with the output, not in data/tmp, because worktree previews
// share data/ but each has its own views-built.
//
// Decision on partial/targeted build helpers (e.g. running templates.js
// directly for fast local iteration, or the "templates/" branch of the
// watcher handler below): they do not update the fingerprint themselves.
// Instead, computeViewsHash() is required to cover every input a helper
// reads from, so a helper's change only ever causes a rebuild. If a new build
// script starts reading from another directory, that directory needs to be
// added to computeViewsHash(), the same way TEMPLATES_SOURCE_DIRECTORY was.
const BUILD_HASH_PATH = join(DESTINATION_DIRECTORY, ".build-hash");

// A build without the template ZIPs can't stand in for one with them, so a
// fingerprint from such a build (the specs') only satisfies another.
const NO_ZIP_PREFIX = "no-zip:";

// Every input but the views themselves: the build scripts and what they
// read. A change to one of these rebuilds everything.
function scriptInputs() {
  return [
    // templates.js also reads from here (see loadTemplates in templates.js),
    // so it must affect the fingerprint too.
    TEMPLATES_SOURCE_DIRECTORY,

    // Also the build scripts that affect the output
    join(__dirname, "css.js"),
    join(__dirname, "js.js"),
    join(__dirname, "html.js"),
    join(__dirname, "tools.js"),
    join(__dirname, "templates.js"),
    // templates.js bakes the template editor's colour and font controls
    // into each template's page
    join(__dirname, "../../dashboard/site/template/load/color-inputs.js"),
    join(__dirname, "../../dashboard/site/template/load/font-inputs.js"),
    join(__dirname, "../../dashboard/site/template/load/util/font.js"),
    join(__dirname, "pageSpecificAssets.js"),
    // This file's own copy step (handle) and the thumbnails it makes
    __filename,
    join(__dirname, "generate-thumbnail.js"),
    join(__dirname, "favicon.js"),
    join(__dirname, "home-tools-sprite.js"),
    join(__dirname, "featured-avatar.js"),
    join(__dirname, "../home-tools.js"),
    join(__dirname, "../tools/git-commits.js"),
    join(__dirname, "../tools/hljs.js"),
    join(__dirname, "../tools/inline-icons.js"),
    join(__dirname, "../tools/finder/build.js"),
    // pane renders the docs windows and its stylesheet is in the docs bundle
    ...recursiveReadDir(join(__dirname, "../../helper/pane")).filter((f) =>
      /\/helper\/pane\/(index\.js|lib\/|css\/|icons\/)/.test(f)
    ),
  ];
}

function computeViewsHash() {
  // All files in the views directory, and every other input
  return fingerprintFiles([SOURCE_DIRECTORY, ...scriptInputs()]);
}

// Incremental development builds. Beside the fingerprint, each build records
// the other inputs' fingerprint and each view's size and modification time.
// When only views have changed since (a branch switch, edits while the server
// was down), the next start rebuilds just those, as the watcher would,
// rather than all 800 or so files and every step.
const BUILD_STATE_PATH = join(DESTINATION_DIRECTORY, ".build-state.json");

async function viewSignatures() {
  const signatures = {};
  await Promise.all(
    recursiveReadDir(SOURCE_DIRECTORY).map(async (file) => {
      const stat = await fs.stat(file).catch(() => null);
      if (stat)
        signatures[file.slice(SOURCE_DIRECTORY.length + 1)] =
          stat.mtimeMs + ":" + stat.size;
    })
  );
  return signatures;
}

async function recordBuildState(skipZip) {
  await fs.outputJson(BUILD_STATE_PATH, {
    scripts:
      (skipZip ? NO_ZIP_PREFIX : "") + (await fingerprintFiles(scriptInputs())),
    views: await viewSignatures(),
  });
}

// The views added, changed or removed since the last build, or null when
// something else changed too (or nothing was recorded), which needs a full
// build
async function changedViews(skipZip) {
  const state = await fs.readJson(BUILD_STATE_PATH).catch(() => null);
  if (!state || !state.views) return null;

  const scripts = await fingerprintFiles(scriptInputs());
  if (
    state.scripts !== scripts &&
    !(skipZip && state.scripts === NO_ZIP_PREFIX + scripts)
  )
    return null;

  const now = await viewSignatures();
  return {
    changed: Object.keys(now).filter((file) => state.views[file] !== now[file]),
    removed: Object.keys(state.views).filter((file) => !(file in now)),
  };
}

// Rebuilds the views changed since the last build, as the watcher does,
// but each bundle and page set once however many of its files changed.
// Resolves to false if a file could not be built.
async function rebuildChanged({ changed, removed }) {
  const handler = handle();
  const results = [];
  let css = false;
  let js = false;

  for (const path of removed) {
    await fs.remove(join(DESTINATION_DIRECTORY, path));
    if (path.endsWith(".css")) css = true;
    if (path.endsWith(".js")) js = true;
  }

  const rest = [];
  for (const path of changed) {
    if (path.endsWith(".css") || path.endsWith(".js")) {
      await fs.copy(
        join(SOURCE_DIRECTORY, path),
        join(DESTINATION_DIRECTORY, path)
      );
      if (path.endsWith(".css")) css = true;
      else js = true;
    } else if (path.includes("tools/") || path.startsWith("templates/")) {
      rest.push(path);
    } else {
      results.push(await handler(path));
    }
  }

  // The tools' and templates' pages are each rebuilt once, from all their
  // sources
  if (rest.some((path) => path.includes("tools/")))
    results.push(await handler("how/tools/"));
  if (rest.some((path) => path.startsWith("templates/")))
    results.push(await handler("templates/"));
  if (css) await buildCSS();
  if (js) await buildJS();

  return !results.includes(false);
}

async function isUpToDate(hash, skipZip) {
  const recorded = await fs.readFile(BUILD_HASH_PATH, "utf8").catch(() => "");
  return recorded === hash || (skipZip && recorded === NO_ZIP_PREFIX + hash);
}

async function recordBuildHash(hash, skipZip = false) {
  await fs.outputFile(BUILD_HASH_PATH, (skipZip ? NO_ZIP_PREFIX : "") + hash);
}

// Builds don't overlap: a second call in this process, or a second process
// (a nodemon restart overlapping a build, or a manual build while the server is
// rebuilding), would write the same files as the first.
// A mkdir lock covers both.
const BUILD_LOCK_WAIT_MS = 50;
const BUILD_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const BUILD_LOCK_FRESH_MS = 1000;
const BUILD_LOCK_LOG_INTERVAL_MS = 10 * 1000;

// One lock per checkout: the tmp directory is shared by the main checkout
// and the worktree previews, each in its own container, where another
// container's holder looks dead (its pid isn't ours to see) and its lock
// would be taken over, or a live one waited on for nothing. Named by
// config.checkout, since every container's views are at the same path
function documentationBuildLockPath() {
  return join(
    config.tmp_directory,
    "documentation-build-" + config.checkout + ".lock"
  );
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// /proc/<pid>/stat field 22 is the process start time. A recycled pid has a
// different start time, so a lock whose holder has exited can be reclaimed
// even when the numeric pid now belongs to an unrelated process.
function processStartTicks(pid) {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2);
    return rest.split(" ")[19] || "";
  } catch (err) {
    return "";
  }
}

function currentLockToken() {
  const start = processStartTicks(process.pid);
  return start ? process.pid + ":" + start : String(process.pid);
}

function lockTokenIsLive(token) {
  const [pidText, start] = String(token || "").split(":");
  const pid = parseInt(pidText, 10);
  if (!processIsAlive(pid)) return false;
  if (!start) return true;
  const now = processStartTicks(pid);
  if (!now) return true;
  return now === start;
}

async function readLockOwner(lockPath) {
  return String(
    await fs.readFile(join(lockPath, "pid"), "utf8").catch(() => "")
  ).trim();
}

function releaseDocumentationBuildLock(lockPath) {
  return async function release() {
    const ownerText = await readLockOwner(lockPath);
    if (ownerText !== currentLockToken()) {
      console.log(
        clfdate(),
        "Documentation build:",
        "Leaving build lock owned by",
        ownerText || "unknown",
        lockPath
      );
      return;
    }

    console.log(
      clfdate(),
      "Documentation build:",
      "Releasing build lock",
      lockPath
    );
    // Move the lock aside before deleting it. A waiter that read the owner as
    // empty mid-removal can otherwise write its claim file into the directory
    // being removed, and the removal's rmdir fails with ENOTEMPTY.
    const releasingPath =
      lockPath + ".releasing-" + process.pid + "-" + Date.now();
    await fs.rename(lockPath, releasingPath);
    await fs.remove(releasingPath);
    console.log(
      clfdate(),
      "Documentation build:",
      "Released build lock",
      lockPath
    );
  };
}

// Claim the existing directory in place. Renaming it aside would let another
// waiter mkdir a new lock, then have this waiter's rename move that live lock
// out from under them. The exclusive claim file is the revalidation: only one
// waiter creates it, and it adopts the directory only if the owner token is
// still the dead one it observed.
async function takeOverStaleLock(lockPath, observedToken, observedStat) {
  const claimPath = join(lockPath, "claim");
  try {
    await fs.writeFile(claimPath, currentLockToken(), { flag: "wx" });
  } catch (err) {
    // ENOENT: the owner released the lock between our observation and now.
    if (err.code === "ENOENT") return false;
    if (err.code !== "EEXIST") throw err;
    const claimStat = await fs.stat(claimPath).catch(() => null);
    const claimToken = String(
      await fs.readFile(claimPath, "utf8").catch(() => "")
    ).trim();
    const claimFresh =
      claimStat && Date.now() - claimStat.mtimeMs < BUILD_LOCK_FRESH_MS;
    if (!lockTokenIsLive(claimToken) && !claimFresh) {
      await fs.remove(claimPath).catch(() => {});
    }
    return false;
  }

  try {
    const tokenNow = await readLockOwner(lockPath);
    const statNow = await fs.stat(lockPath).catch(() => null);
    if (
      !statNow ||
      statNow.dev !== observedStat.dev ||
      statNow.ino !== observedStat.ino ||
      tokenNow !== observedToken ||
      lockTokenIsLive(tokenNow)
    ) {
      return false;
    }
    if (!tokenNow) {
      // Use the directory stat observed before creating the claim. Creating
      // the claim itself updates the directory mtime and would otherwise make
      // every empty stale lock look fresh forever.
      if (Date.now() - observedStat.mtimeMs < BUILD_LOCK_FRESH_MS) return false;
    }
    await fs.writeFile(join(lockPath, "pid"), currentLockToken());
    return true;
  } finally {
    await fs.remove(claimPath).catch(() => {});
  }
}

async function acquireDocumentationBuildLock() {
  const lockPath = documentationBuildLockPath();
  const startedAt = Date.now();
  let lastWaitLogAt = 0;
  console.log(
    clfdate(),
    "Documentation build:",
    "Acquiring build lock",
    lockPath
  );
  await fs.ensureDir(config.tmp_directory);
  const deadline = Date.now() + BUILD_LOCK_TIMEOUT_MS;

  for (;;) {
    try {
      // mkdir is atomic, so two builders cannot both enter this section.
      await fs.mkdir(lockPath);
      await fs.writeFile(join(lockPath, "pid"), currentLockToken());
      console.log(
        clfdate(),
        "Documentation build:",
        "Acquired build lock after",
        ((Date.now() - startedAt) / 1000).toFixed(1),
        "seconds",
        lockPath
      );
      return releaseDocumentationBuildLock(lockPath);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }

    const stat = await fs.stat(lockPath).catch(() => null);
    if (!stat) continue;

    if (!stat.isDirectory()) {
      await fs.remove(lockPath).catch(() => {});
      continue;
    }

    const ownerText = await readLockOwner(lockPath);
    const freshEmpty =
      !ownerText && Date.now() - stat.mtimeMs < BUILD_LOCK_FRESH_MS;
    if (!lockTokenIsLive(ownerText) && !freshEmpty) {
      if (await takeOverStaleLock(lockPath, ownerText, stat)) {
        console.log(
          clfdate(),
          "Documentation build:",
          "Reclaimed stale build lock after",
          ((Date.now() - startedAt) / 1000).toFixed(1),
          "seconds; previous owner was",
          ownerText || "unknown",
          lockPath
        );
        return releaseDocumentationBuildLock(lockPath);
      }
    }

    const now = Date.now();
    if (now - lastWaitLogAt >= BUILD_LOCK_LOG_INTERVAL_MS) {
      console.log(
        clfdate(),
        "Documentation build:",
        "Waiting for build lock held by",
        ownerText || "unknown",
        "(pid live:",
        lockTokenIsLive(ownerText),
        ") for",
        ((now - startedAt) / 1000).toFixed(1),
        "seconds",
        lockPath
      );
      lastWaitLogAt = now;
    }

    if (now > deadline) {
      const error = new Error(
        "Timed out waiting for the documentation build lock (holder " +
          (ownerText || "unknown") +
          ")"
      );
      error.code = "ELOCKED";
      console.error(
        clfdate(),
        "Documentation build:",
        error.message,
        "after",
        ((now - startedAt) / 1000).toFixed(1),
        "seconds",
        lockPath
      );
      throw error;
    }

    await new Promise((resolve) => setTimeout(resolve, BUILD_LOCK_WAIT_MS));
  }
}

function withDocumentationBuildLock(task) {
  return acquireDocumentationBuildLock().then(async (release) => {
    try {
      return await task();
    } finally {
      await release();
    }
  });
}

async function logBuildStep(name, task) {
  const startedAt = Date.now();
  console.log(clfdate(), "Documentation build:", "Starting", name);

  try {
    const result = await task();
    console.log(
      clfdate(),
      "Documentation build:",
      "Finished",
      name,
      "in",
      ((Date.now() - startedAt) / 1000).toFixed(1),
      "seconds"
    );
    return result;
  } catch (err) {
    console.error(
      clfdate(),
      "Documentation build:",
      "Failed",
      name,
      "after",
      ((Date.now() - startedAt) / 1000).toFixed(1),
      "seconds",
      err
    );
    throw err;
  }
}

// Resolves to false if the file could not be built
const handle =
  (initial = false) =>
  async (path) => {
    try {
      if (path.endsWith("README")) {
        return;
      }

      // pane's stylesheets and icons (watched below): its stylesheet only
      if (path.startsWith("helper/pane/")) {
        if (initial) return;
        await buildCSS(path);
        return;
      }

      if (path.includes("tools/")) {
        if (initial) return;
        console.log("Rebuilding tools");
        await tools();
        await buildHomeToolsSprite();
        return;
      }

      if (path.startsWith("templates/")) {
        if (initial) return;
        console.log("Rebuilding templates pages");
        await templates();
        return;
      }

      // The homepage's folder pictures, and the map of their versions
      if (path.startsWith("images/folders/")) {
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
        if (!initial) await buildFolderWindows();
        return;
      }

      if (path.includes("images/examples") && path.endsWith(".png")) {
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
        await generateThumbnail(
          join(SOURCE_DIRECTORY, path),
          join(
            DESTINATION_DIRECTORY,
            dirname(path),
            basename(path, extname(path)) + "-thumb.png"
          )
        );
        await generateThumbnail(
          join(SOURCE_DIRECTORY, path),
          join(
            DESTINATION_DIRECTORY,
            dirname(path),
            basename(path, extname(path)) + "-icon.png"
          ),
          { width: 48 }
        );
        if (basename(path) === "0.png") {
          await generateThumbnail(
            join(SOURCE_DIRECTORY, path),
            join(DESTINATION_DIRECTORY, dirname(path), "0-card.webp"),
            { width: 840 }
          );
          // The template cards' srcset (index.html, templates/
          // template-list.html): the cards show at 90 to 430px wide, so
          // a browser picks the nearest of these for its screen instead
          // of downscaling the 840px copy
          for (const width of [...CARD_WIDTHS, ...PAGE_WIDTHS]) {
            await generateThumbnail(
              join(SOURCE_DIRECTORY, path),
              join(DESTINATION_DIRECTORY, dirname(path), `0-${width}.webp`),
              { width }
            );
          }
          // The same in AVIF, which browsers that read it take instead
          // (<picture> in index.html, templates/template-list.html and
          // templates/template.html)
          for (const width of AVIF_WIDTHS) {
            await generateThumbnail(
              join(SOURCE_DIRECTORY, path),
              join(DESTINATION_DIRECTORY, dirname(path), `0-${width}.avif`),
              { width }
            );
          }
        }
      } else if (
        path.startsWith("images/home-video/") &&
        path.endsWith(".jpg")
      ) {
        // The video thumbnail's photos show as icons about 10px across
        // (documentation/home-video.js): 80px is enough for a screen with
        // three pixels to the point, on hover
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
        await sharp(join(SOURCE_DIRECTORY, path))
          .resize(HOME_VIDEO_ICON, HOME_VIDEO_ICON, { fit: "inside" })
          .webp({ quality: 85 })
          .toFile(join(DESTINATION_DIRECTORY, path.replace(/\.jpg$/, ".webp")));
        // A larger copy where the picture is big enough: the site in Safari
        // shows it as a grid tile and full width (Sunset.jpg, dragged in),
        // about 150px across on the card
        const { width } = await sharp(join(SOURCE_DIRECTORY, path)).metadata();
        if (width >= HOME_VIDEO_LARGE) {
          await sharp(join(SOURCE_DIRECTORY, path))
            .resize({ width: HOME_VIDEO_LARGE })
            .webp({ quality: 80 })
            .toFile(
              join(
                DESTINATION_DIRECTORY,
                path.replace(/\.jpg$/, "-" + HOME_VIDEO_LARGE + ".webp")
              )
            );
        }
      } else if (path.startsWith("images/featured/") && path.endsWith(".jpg")) {
        // The pages show the WebP copy (documentation/featured/index.js)
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
        await featuredAvatar(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path.replace(/\.jpg$/, ".webp"))
        );
      } else if (path.endsWith(".html") && !path.includes("dashboard/")) {
        await buildHTML(path);
      } else if (path.endsWith(".css") && !initial) {
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
        // Only the bundles this file goes into
        await buildCSS(path);
      } else if (path.endsWith(".js") && !initial) {
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
        await buildJS();
      } else {
        await fs.copy(
          join(SOURCE_DIRECTORY, path),
          join(DESTINATION_DIRECTORY, path)
        );
      }
    } catch (e) {
      console.error(e);
      return false;
    }
  };

async function buildDocumentation({ watch = false, skipZip = false } = {}) {
  const now = Date.now();

  // Fingerprint (development only)
  let hash = null;
  let upToDate = false;

  if (config.environment === "development") {
    hash = await logBuildStep(
      "hashing views and build scripts",
      computeViewsHash
    );
    upToDate = await isUpToDate(hash, skipZip);
    console.log(
      clfdate(),
      "Documentation build:",
      upToDate ? "Generated views are up to date" : "Generated views are stale"
    );
  }

  // we only reset the destination directory in production
  if (config.environment !== "development") {
    await logBuildStep("clearing generated views", () =>
      fs.emptyDir(DESTINATION_DIRECTORY)
    );
  } else {
    await logBuildStep("ensuring generated views directory", () =>
      fs.ensureDir(DESTINATION_DIRECTORY)
    );
  }

  // Only the views changed: rebuild those
  if (!upToDate && config.environment === "development") {
    const changes = await changedViews(skipZip);
    if (changes) {
      await fs.remove(BUILD_HASH_PATH);
      const built = await logBuildStep(
        `rebuilding ${changes.changed.length + changes.removed.length} changed documentation files`,
        () => rebuildChanged(changes)
      );
      if (built) {
        await recordBuildHash(hash, skipZip);
        await recordBuildState(skipZip);
      }
      upToDate = true;
    }
  }

  // Only run expensive build steps if the output is stale
  if (!upToDate) {
    // A build cut short must not pass for a finished one
    await fs.remove(BUILD_HASH_PATH);

    if (!skipZip) {
      await logBuildStep("generating template ZIP files", zip);
    }

    await logBuildStep("generating favicon", () =>
      favicon(
        join(SOURCE_DIRECTORY, "favicon.svg"),
        join(DESTINATION_DIRECTORY, "favicon.ico")
      )
    );

    const paths = recursiveReadDir(SOURCE_DIRECTORY).map((path) =>
      path.slice(SOURCE_DIRECTORY.length + 1)
    );

    const initialHandler = handle(true);

    const copied = await logBuildStep(
      `copying ${paths.length} documentation source files`,
      () => Promise.all(paths.map(initialHandler))
    );

    await logBuildStep("building tool pages", tools);
    await logBuildStep(
      "listing the homepage's folder pictures",
      buildFolderWindows
    );
    await logBuildStep(
      "building the homepage's tools sprite",
      buildHomeToolsSprite
    );
    await logBuildStep("building documentation template pages", templates);

    await logBuildStep("building documentation and dashboard CSS", buildCSS);

    await logBuildStep(
      "building documentation and dashboard JavaScript",
      buildJS
    );

    try {
      console.log(
        clfdate(),
        "Generating list of recent activity for the news page"
      );
      await logBuildStep("generating recent activity list", gitCommits);
      console.log(
        clfdate(),
        "Generated list of recent activity for the news page"
      );
    } catch (e) {
      console.error(
        "Failed to generate list of recent activity for the news page"
      );
      console.error(e);
    }

    // The pages built ahead, which the server sends as files
    // (documentation/prerender.js). Not in development, where the views
    // change under the server and each request renders afresh.
    // A failure leaves every page to the server, as before, rather than
    // failing the image.
    if (config.environment !== "development") {
      try {
        await logBuildStep("prerendering the public pages", prerender);
      } catch (e) {
        await fs.remove(join(DESTINATION_DIRECTORY, prerender.DIRECTORY));
      }
    }

    // The hash from before the build: a source edited during it (the watcher
    // isn't running yet) then makes the next start build again. A file that
    // failed does the same, rather than staying broken until it next changes.
    if (config.environment === "development" && !copied.includes(false)) {
      await recordBuildHash(hash, skipZip);
      await recordBuildState(skipZip);
    }
  }

  console.log(
    clfdate(),
    "Build completed in",
    (Date.now() - now) / 1000,
    "seconds"
  );

  if (watch) {
    const handler = handle();
    // One queue for the whole burst. Each chokidar event used to start its
    // own lock wait, so a branch switch could time out later files with
    // ELOCKED before they were rebuilt.
    const enqueue = createWatchQueue(async (batch) => {
      await withDocumentationBuildLock(async () => {
        await fs.remove(BUILD_HASH_PATH);
        const results = [];
        for (const filePath of batch) results.push(await handler(filePath));
        if (config.environment === "development" && !results.includes(false)) {
          await recordBuildHash(await computeViewsHash(), skipZip);
          await recordBuildState(skipZip);
        }
      });
      // The local proxy caches the site's pages, as in production, where a
      // deploy restarts Node and setup flushes them. Required here: it opens
      // a Redis client, which the image's build of the docs has no use for.
      require("../tools/flush-cache")();
    });

    chokidar
      .watch(SOURCE_DIRECTORY, {
        cwd: SOURCE_DIRECTORY,
        ignoreInitial: true,
      })
      .on("all", (event, filePath) => {
        enqueue(filePath);
      });

    // pane's stylesheets and icons, which nodemon leaves to this watcher
    // (scripts/development/unit/node.sh, docker-compose.worktree.yml): an
    // edit rebuilds pane's stylesheet without restarting the server
    const PANE_DIRECTORY = join(__dirname, "../../helper/pane");
    chokidar
      .watch(["css", "icons"], { cwd: PANE_DIRECTORY, ignoreInitial: true })
      .on("all", (event, filePath) => {
        enqueue("helper/pane/" + filePath);
      });
  }
}

function createWatchQueue(runBatch) {
  const pending = [];
  let draining = false;
  let drainPromise = null;

  function enqueue(filePath) {
    if (filePath) pending.push(filePath);
    if (draining) return drainPromise;

    draining = true;
    drainPromise = (async () => {
      let failed = false;
      try {
        while (pending.length && !failed) {
          const batch = [...new Set(pending.splice(0, pending.length))];
          try {
            await runBatch(batch);
          } catch (err) {
            console.error(err);
            pending.unshift(...batch);
            failed = true;
          }
        }
      } finally {
        draining = false;
        drainPromise = null;
        if (pending.length && !failed) enqueue();
      }
    })();

    return drainPromise;
  }

  return enqueue;
}

module.exports = (options) =>
  withDocumentationBuildLock(() => buildDocumentation(options));

async function buildHTML(path) {
  const contents = await fs.readFile(join(SOURCE_DIRECTORY, path), "utf-8");
  const result = await html(contents, { path });

  await fs.outputFile(join(DESTINATION_DIRECTORY, path), result);
}

if (require.main === module) {
  console.log("Building documentation");
  module.exports();
  console.log("Documentation built");
}

module.exports.computeViewsHash = computeViewsHash;
module.exports.rebuildTools = () => withDocumentationBuildLock(tools);
module.exports.createWatchQueue = createWatchQueue;
module.exports.documentationBuildLockPath = documentationBuildLockPath;
