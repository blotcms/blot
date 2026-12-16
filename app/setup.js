const config = require("./config");
const fs = require("fs-extra");
const path = require("path");

const client = require("./models/client");
const documentation = require("./documentation/build");
const templates = require("./templates");
const clfdate = require("./helper/clfdate");
const scheduler = require("./scheduler");
const logRedisCacheStats = require("./scheduler/redis-cache-stats");
const logRenderCacheStats = require("./scheduler/render-cache-stats");
const renderTimeMetric = require("./blog/render/renderTimeMetric");
const flush = require("./documentation/tools/flush-cache");
const configureLocalBlogs = require("./configure-local-blogs");
const purgeCdnUrlsOnce = require("./helper/purgeCdnUrlsOnce");
const { assertConfigured: assertStorageBucket } = require("./storage/s3");
const servesOnly = require("./helper/servesOnly");

// The offline queue is still on while we boot, so a command sent while Redis
// is unreachable waits for the connection instead of failing. Don't let that
// stop the server from listening.
const REDIS_BOOT_TIMEOUT_MS = 10 * 1000;

const FEATURED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FEATURED_CLAIM_SECONDS = 15 * 60;

const log = (...args) =>
  console.log.apply(null, [clfdate(), "Setup:", ...args]);

async function runPostListenTasks() {
  log("Running post-listen tasks asynchronously");

  // Node writes this cache at exit, which nodemon's restart signal skips
  if (process.env.NODE_COMPILE_CACHE) require("module").flushCompileCache();

  const logError = (message, error) => {
    console.error(clfdate(), "Setup:", message, error || "");
  };

  let templatesBuilt = false;

  // Every process builds templates: the build takes a Redis lock and the
  // losers find nothing to change. In development, preview slots overwrite
  // the shared dev templates with their worktree's copy.
  log("Building templates after listen");
  try {
    const development = config.environment === "development";
    // One watcher is enough: node-a's (node-b runs in local development too)
    const watch = development && !config.worker_child;
    await templates({ watch, skipUnchanged: development });
    templatesBuilt = true;
    log("Built templates after listen");
  } catch (err) {
    logError("Failed to build templates after listen", err);
  }

  try {
    // Each application process owns an independent client-side Redis cache.
    log("Starting Redis cache stats logging asynchronously");
    setInterval(logRedisCacheStats, 60 * 1000);
  } catch (err) {
    logError("Failed to start Redis cache stats logging", err);
  }

  try {
    // Process memory plus the render-path in-process LRU caches, so heap
    // growth can be correlated against cache footprint after the fact.
    log("Starting render cache stats logging asynchronously");
    setInterval(logRenderCacheStats, 60 * 1000);
  } catch (err) {
    logError("Failed to start render cache stats logging", err);
  }

  try {
    log("Starting event loop monitor");
    require("./helper/eventLoopMonitor").start();
  } catch (err) {
    logError("Failed to start event loop monitor", err);
  }

  try {
    // Every container renders customer pages, so every container flushes
    // its own p95 window to Redis for the daily update email to read back.
    log("Starting render time metric flushing asynchronously");
    renderTimeMetric.start();
  } catch (err) {
    logError("Failed to start render time metric flushing", err);
  }

  // The background jobs below run in every process except node-a in a unit,
  // which only serves (helper/servesOnly, #2990). Each is shared out between
  // the processes that run it by Redis locks and leases.
  const runsJobs = !servesOnly();
  if (!runsJobs) log("Serving only: background jobs run in the worker child");

  try {
    // Every process that runs jobs polls for scheduled entries that have
    // come due
    if (runsJobs) {
      log("Starting scheduled entry publication asynchronously");
      const { alarm } = require("./models/entry/scheduled");
      alarm.start();
      // Claim nothing new once draining; an unfinished one is retried elsewhere
      require("./helper/drain").onStart(() => {
        alarm
          .stop()
          .catch((err) =>
            logError("Failed to stop scheduled entry publication", err)
          );
      });
    }
  } catch (err) {
    logError("Failed to start scheduled entry publication", err);
  }

  try {
    // Any process may claim a due alarm, so every one that runs jobs polls
    if (runsJobs) {
      log("Starting welcome email alarm");
      const welcomeEmailAlarm =
        require("./models/user/scheduleWelcomeEmail").alarm;
      welcomeEmailAlarm.start();
      require("./helper/drain").onStart(() => welcomeEmailAlarm.stop());
    }
  } catch (err) {
    logError("Failed to start welcome email alarm", err);
  }

  try {
    // Webhooks that arrived while their blog was syncing leave a follow-up
    // sync which any process that runs jobs may run. Previews share the dev
    // Redis and skip them, as they skip the clients.
    if (!config.preview && runsJobs) {
      log("Starting follow-up syncs");
      const followUpSync = require("./clients/util/followUpSync");
      // Loads each client's routes, which create their follow-up syncs
      require("./clients");
      followUpSync.startAll();
      require("./helper/drain").onStart(() => {
        followUpSync
          .stopAll()
          .catch((err) => logError("Failed to stop follow-up syncs", err));
      });
    }
  } catch (err) {
    logError("Failed to start follow-up syncs", err);
  }

  try {
    // Whole-blog rebuilds a settings change or the dashboard queued, and any
    // a killed process left part done. Any process that runs jobs may run
    // them. Previews share the dev Redis and skip them.
    if (!config.preview && runsJobs) {
      log("Starting pending rebuilds");
      const pendingRebuilds = require("./sync/pendingRebuilds");
      pendingRebuilds.start();
      require("./helper/drain").onStart(() => {
        pendingRebuilds
          .stop()
          .catch((err) => logError("Failed to stop pending rebuilds", err));
      });
    }
  } catch (err) {
    logError("Failed to start pending rebuilds", err);
  }

  try {
    // Paths a sync mirrored and left to build (sync/buildQueue), and any a
    // killed process left part built. Any process that runs jobs may build
    // them; previews share the dev Redis and skip them.
    if (!config.preview && runsJobs) {
      log("Starting the build queue");
      const buildQueue = require("./sync/buildQueue");
      buildQueue.start();
      require("./helper/drain").onStart(() => {
        buildQueue
          .stop()
          .catch((err) => logError("Failed to stop the build queue", err));
      });
    }
  } catch (err) {
    logError("Failed to start the build queue", err);
  }

  try {
    // Site exports (app/export/job) and restores (app/export/restore/job)
    // queued from the dashboard. Any process
    // that runs jobs may build one; previews share the dev Redis and skip them.
    if (!config.preview && runsJobs) {
      log("Starting site exports and restores");
      const alarms = [
        require("./export/job").alarm,
        require("./export/restore/job").alarm,
      ];
      for (const exportAlarm of alarms) exportAlarm.start();
      require("./helper/drain").onStart(() => {
        for (const exportAlarm of alarms)
          exportAlarm
            .stop()
            .catch((err) => logError("Failed to stop site exports", err));
      });
    }
  } catch (err) {
    logError("Failed to start site exports", err);
  }

  try {
    // Rebuilds of dependent entries a killed sync left pending, for blogs
    // which don't sync again (sync/dependentsAlarm). Any process that runs
    // jobs may run them; previews share the dev Redis and skip them.
    if (!config.preview && runsJobs) {
      log("Starting the dependents alarm");
      const dependentsAlarm = require("./sync/dependentsAlarm");
      dependentsAlarm.start();
      require("./helper/drain").onStart(() => {
        dependentsAlarm
          .stop()
          .catch((err) => logError("Failed to stop the dependents alarm", err));
      });
    }
  } catch (err) {
    logError("Failed to start the dependents alarm", err);
  }

  // Cron jobs and client jobs take Redis locks, so every process that runs
  // jobs runs them.
  // Worktree previews share the dev Redis and skip them.
  try {
    if (!config.preview && runsJobs) {
      log("Starting scheduler asynchronously");
      scheduler();
    }
  } catch (err) {
    logError("Failed to start scheduler", err);
  }

  // Blogs named like a demo folder follow it: settings from its config.js and
  // files through the Local client. Before the clients start, so they're on it.
  try {
    if (!config.preview && runsJobs && config.environment === "development") {
      await require("./templates/demo/local").start();
    }
  } catch (err) {
    logError("Failed to sync demo folder blogs", err);
  }

  try {
    if (!config.preview && runsJobs) {
      const clients = Object.values(require("./clients"));
      for (const { init, display_name } of clients) {
        if (init) {
          console.log(
            clfdate(),
            display_name + " client:",
            "Initializing asynchronously"
          );
          try {
            init();
          } catch (err) {
            logError(`Error initializing ${display_name} client`, err);
          }
        }
      }
    }
  } catch (err) {
    logError("Failed while initializing clients", err);
  }

  // A forked worker child (helper/workerChild) leaves the rest to its parent,
  // which has done it already: a child crash-looping on restart would
  // otherwise flush the proxy caches and call Bunny each time
  if (config.worker_child) return;

  try {
    if (templatesBuilt) {
      log("Flushing caches after template rebuild");
    } else {
      log("Flushing caches asynchronously");
    }
    flush();
  } catch (err) {
    logError("Failed to flush caches", err);
  }

  try {
    if (config.environment === "development") {
      log("Configuring local blogs asynchronously");
      configureLocalBlogs();
    }
  } catch (err) {
    logError("Failed to configure local blogs", err);
  }

  // The production demo blogs are synced by the deploy, not here: the image
  // doesn't carry their folders (scripts/deploy/demo-folders.js, #2940).

  try {
    const cdnURL = require("./documentation/tools/cdn-url-helper")({
      cacheID: new Date().getTime(),
      viewDirectory: config.views_directory,
    })();

    const urls = [
      "/dashboard.min.css",
      "/dashboard.min.js",
      "/documentation.min.css",
      "/documentation-finder.min.css",
      "/documentation-pane.min.css",
      "/documentation.min.js",
    ].map((path) => cdnURL(path, (p) => p));

    await purgeCdnUrlsOnce(urls);
  } catch (err) {
    logError("Failed to run function to purge Bunny CDN cache", err);
  }
}

// The boot sequence, one step after another. The first step to fail stops
// the rest and the promise rejects, which app/index.js leaves unhandled, so
// a failed boot exits the process.
async function main() {
  // Generated assets live only in the storage bucket: without one every
  // build and upload would fail, so refuse to start
  assertStorageBucket();

  await refreshFeatured();

  log("Creating required directories");
  await fs.ensureDir(config.log_directory);
  await fs.ensureDir(config.tmp_directory);
  log("Created required directories");

  await createSSLKey();

  // The docker build stage for production runs this script ahead of time
  if (config.environment !== "development") return;
  // node-a builds and watches them for both processes
  if (config.worker_child) return;

  // Not awaited, so a restart serves as soon as the modules have loaded. A
  // build whose inputs changed takes most of a minute, and blogs and the
  // dashboard don't need it; the brochure serves the previous build's output
  // until it finishes.
  buildDocumentationInBackground();
}

function buildDocumentationInBackground() {
  log("Building documentation assets in the background");
  documentation({ watch: true }).then(
    () => {
      log("Built documentation assets");
      // The local proxy may have cached a page rendered from the output of
      // the previous build
      flush();
    },
    (err) => {
      console.error(
        clfdate(),
        "Setup:",
        "Failed to build documentation assets",
        err
      );
    }
  );
}

async function refreshFeatured() {
  // The parent of a forked worker child has cleared it
  if (config.worker_child) return;

  // In development, drop the cached copy so edits to the seed list show.
  if (config.environment === "development") {
    await fs.remove(
      path.join(config.data_directory, "featured", "featured.json")
    );
    return;
  }

  // Elsewhere keep the previously filtered featured.json rather than
  // clearing it: the seed list is unfiltered, so sites that have since
  // left Blot ('your domain is almost set up') would show until the
  // filter finished. Re-filter from the seed in the background.

  // Every deploy starts several processes, and each check is about 70
  // fetches. Skip it when the daily check (or an earlier start) ran lately,
  // and let one process at a time claim it: the claim covers the minutes the
  // check takes, after which the fresh featured.json makes the others skip.
  // The list on disk is the one already being served, so skipping leaves
  // nothing stale beyond what the daily check would have refreshed.
  const file = path.join(config.data_directory, "featured", "featured.json");
  try {
    const { mtimeMs } = await fs.stat(file);
    if (Date.now() - mtimeMs < FEATURED_MAX_AGE_MS) {
      log("Featured sites were checked recently, skipping");
      return;
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  // The refresh is optional: a unit started against a read-only replica
  // (config/host/cycle.sh) can't write the claim, and must still start
  let claimed;
  try {
    claimed = await client.set("featured:check-claim", "1", {
      NX: true,
      EX: FEATURED_CLAIM_SECONDS,
    });
  } catch (err) {
    log("Could not claim the featured sites check, skipping", err.message);
    return;
  }
  if (claimed !== "OK") {
    log("Another process is checking featured sites, skipping");
    return;
  }

  log("Refreshing featured sites in the background");
  require("./documentation/featured/check")()
    .then(() => log("Refreshed featured sites"))
    .catch((err) => log("Error refreshing featured sites", err));
}

async function createSSLKey() {
  // Blot's SSL certificate system requires the existence
  // of the domain key in redis. See config/nginx/auto-ssl.conf
  // for more information about the specific implementation.
  // Anyway, so that the homepage. We redirect the 'www' subdomain
  // to the apex domain, but we need to generate a cert to do this.
  // Typically, domain keys like domain:example.com store a blog's ID
  // but since the homepage is not a blog, we just use a placeholder 'X'
  log("Creating SSL key for redis");
  let timer;
  try {
    await Promise.race([
      client.mSetNX({
        ["domain:" + config.host]: "X",
        ["domain:www." + config.host]: "X",
      }),
      new Promise(function (resolve, reject) {
        // By now models/redis has stopped the client queueing, so
        // requests served from here on fail fast with a 503
        timer = setTimeout(function () {
          reject(new Error("Timed out waiting for Redis"));
        }, REDIS_BOOT_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    console.error(
      "Unable to set domain flag for host" +
        config.host +
        ". SSL may not work on site."
    );
    console.error(err);
  } finally {
    clearTimeout(timer);
  }

  log("Created SSL key for redis");
}

module.exports = main;
module.exports.runPostListenTasks = runPostListenTasks;
