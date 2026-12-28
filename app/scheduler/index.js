const User = require("../models/user");
const dailyUpdate = require("./daily");
const email = require("../helper/email");
const clfdate = require("../helper/clfdate");
const scheduler = require("node-schedule");
const lock = require("../helper/lock");
const client = require("../models/client");
const checkFeaturedSites = require("../documentation/featured/check");
const config = require("../config");
const { isRedisUnavailableError } = require("../helper/redisUnavailable");
const freeDiskSpace = require("./free-disk-space");
const os = require("os");
const fs = require("fs-extra");
const { promisify } = require("util");
const execAsync = promisify(require("child_process").exec);
const zombies = require("./zombies");
const checkCardTesters = require("./check-card-testers");
const subscriptionLifecycleJob = require("./subscription-lifecycle");
const checkPrices = require("./check-prices");
const geoipUpdate = require("../helper/geoip/update");
const geoip = require("../helper/geoip");
const checkSSLCertificates = require("./check-ssl-certificates");
const renewWildcardSSL = require("./renew-wildcard-ssl");
const checkRedisHost = require("./check-redis-host");
const checkReservedInstance = require("./check-reserved-instance");
const checkOneDriveSecret = require("./check-onedrive-secret");
const checkUnitMemory = require("./check-unit-memory");
const readHostMemory = require("./host-memory");
const sweepGit = require("./sweep-git");
const sweep = require("../storage/sweep");
const purgeQueue = require("../cdn/purgeQueue");
const pruneTmp = require("./prune-tmp");
const gitStoreMaintenance = require("./git-store-maintenance");
const resumeBlogRemoval = require("./resume-blog-removal");
const sweepICloudOrphans = require("../clients/icloud/sweepOrphans");
const newsletter = require("../documentation/newsletter");

// If a disk has less than 2GB of space, we should notify the admin.
const MINIMUM_DISK_SPACE_IN_K = 2 * 1024 * 1024;

// The warning emails are sent once per TTL across every process: each
// container runs the per-minute check below, and lock.once in Redis decides
// which one sends. Like the in-memory flags they replace, nothing resets when
// the disk recovers: the keys just expire.
const LOW_DISK_NOTIFIED_KEY = "notify:low-disk-space";
const DISK_NOTIFY_TTL_MS = 24 * 60 * 60 * 1000;

// Never rejects: a failure to send is logged
async function sendLowDiskEmail(disks, headline) {
  try {
    await email.WARNING_LOW_DISK_SPACE(null, { disks, headline });
  } catch (err) {
    console.log(clfdate(), err);
  }
}

// Emails about low disk space, at most once per DISK_NOTIFY_TTL_MS however
// many processes call this. Never rejects.
async function notifyLowDisk(disks) {
  try {
    const lowDisk = disks.some(
      (disk) => disk.available_k < MINIMUM_DISK_SPACE_IN_K
    );

    if (
      lowDisk &&
      (await lock.once(LOW_DISK_NOTIFIED_KEY, DISK_NOTIFY_TTL_MS))
    ) {
      await sendLowDiskEmail(disks, "Warning: Blot's disk is low on space");
    }
  } catch (err) {
    console.error(
      clfdate(),
      "Error checking whether to send low disk space email",
      err
    );
  }
}

// The Redis host check measures "continuous" from the previous run, which may
// have been in another process, so when it last ran is kept in Redis (its
// alert state is at check-redis-host's STATE_KEY).
const REDIS_HOST_CHECKED_AT_KEY = "blot:redis-host:checked-at";

// If Redis is readable but refuses writes (OOM, MISCONF) the SET below fails
// and the stored time goes stale, so the last completed check is also kept in
// this process and the newer of the two is used.
let redisHostCheckedAtInMemory = null;

// The four checks the every-minute job starts. Each one handles its own
// errors, so none of them can reject: an unhandled rejection exits the process.

// Detect any zombie processes
async function checkZombies() {
  try {
    await zombies();
  } catch (err) {
    console.error(clfdate(), "Error checking for zombie processes", err);
  }
}

async function logDiskSpace() {
  let disks;

  try {
    disks = await freeDiskSpace();
  } catch (err) {
    console.error(clfdate(), "Error checking disk space", err);
    return;
  }

  if (!disks) {
    console.error(clfdate(), "Error checking disk space");
    return;
  }

  console.log(
    clfdate(),
    "[STATS]",
    "Available disk space",
    disks.map((disk) => disk.label + "=" + disk.available_human).join(", ")
  );

  await notifyLowDisk(disks);
}

// Print most memory-intensive processes
async function logTopProcesses() {
  let stdout;

  try {
    ({ stdout } = await execAsync(
      "ps -eo pmem,pcpu,comm,args | sort -k 1 -nr | head -10"
    ));
  } catch (err) {
    return;
  }

  if (!stdout) return;

  if (config.environment === "development") {
    // this is annoying in development
  } else {
    console.log(clfdate(), "[STATS]", "top");
    console.log(stdout);
  }
}

// Print cpu and memory information
async function logMemoryStats() {
  let contents;

  try {
    contents = await fs.readFile("/proc/meminfo", "utf-8");
  } catch (err) {
    // This won't work on MacOS
    return;
  }

  if (!contents) return;

  try {
    const stats = {};

    contents
      .trim()
      .split("\n")
      .forEach((line) => {
        stats[line.split(":")[0].trim()] = parseInt(line.split(":")[1].trim());
      });

    const loadavg = os.loadavg()[0];
    const totalCPUs = os.cpus().length;
    const totalmem = stats.MemTotal;
    const freemem = stats.MemAvailable;
    const pretty = (num) => (100 * num).toFixed(3) + "%";

    console.log(
      clfdate(),
      "[STATS]",
      "cpuuse=" + pretty(loadavg / totalCPUs),
      "totalmem=" + stats.MemTotal,
      "totalcpus=" + totalCPUs,
      "memuse=" + pretty((totalmem - freemem) / totalmem)
    );
  } catch (err) {
    console.error(clfdate(), "Error reading memory stats", err);
  }
}

module.exports = function () {
  // Log useful system information, once per minute. The checks run
  // concurrently, as they always have.
  scheduler.scheduleJob("* * * * *", function () {
    checkZombies();
    logDiskSpace();
    logTopProcesses();
    logMemoryStats();
  });

  // Sends the newsletter on its solstice or equinox, but only an issue
  // scheduled by hand (scripts/email/newsletter --schedule) whose file exists
  console.log(clfdate(), "Scheduled daily check for a newsletter to send");
  lock.cron(
    "newsletter",
    { hour: newsletter.HOUR, minute: 0 },
    async function () {
      const result = await newsletter.sendScheduled();
      if (result)
        console.log(
          clfdate(),
          "Sent",
          result.letter,
          "to",
          result.sent,
          "subscribers"
        );
    }
  );

  // Warn users about impending renewals and expiries. The scan looks at every
  // user, and a Redis marker per user and billing period means each warning is
  // sent once however many processes run it.
  console.log(
    clfdate(),
    "Scheduled daily subscription renewal and expiry emails"
  );
  lock.cron("subscription-emails", { hour: 14, minute: 0 }, async function () {
    const sent = await User.sendSubscriptionEmails();
    console.log(
      clfdate(),
      "Sent",
      sent,
      "subscription renewal and expiry emails"
    );
  });

  // Repair users whose welcome email alarm was never set (the sign-up route
  // schedules it after the user is committed, and can fail)
  console.log(clfdate(), "Scheduled daily welcome email alarm reconcile");
  lock.cron(
    "welcome-email-reconcile",
    { hour: 15, minute: 0 },
    async function () {
      const scheduled = await User.scheduleWelcomeEmail.reconcile({ days: 7 });
      console.log(clfdate(), "Re-armed", scheduled, "welcome email alarms");
    }
  );

  // Remove macserver blog folders no connected blog owns (failed disconnects,
  // deleted blogs). Hosts without a macserver (development) skip it.
  if (config.icloud.server_address) {
    console.log(clfdate(), "Scheduled daily iCloud orphan folder sweep");
    lock.cron("icloud-orphan-sweep", { hour: 5, minute: 0 }, async function () {
      try {
        const result = await sweepICloudOrphans({ apply: true });
        console.log(
          clfdate(),
          "iCloud orphan sweep:",
          result.folders,
          "folders,",
          result.removed.length,
          "removed,",
          result.failed.length,
          "failed" + (result.refused ? ", " + result.refused : "")
        );
      } catch (err) {
        console.error(clfdate(), "iCloud orphan sweep failed", err);
      }
    });
  }

  console.log(clfdate(), "Scheduled daily check of storage disk usage");
  // Checks one host's disk: scope "host" once BLOT_HOST_ID is set and there is
  // more than one host.
  lock.cron("disk-usage-report", { hour: 10, minute: 0 }, async function () {
    console.log(clfdate(), "Scheduler: Checking available disk space");

    let stdout;

    try {
      ({ stdout } = await execAsync("df -h"));
    } catch (err) {
      console.error(
        clfdate(),
        "Scheduler: Error checking available disk space",
        err
      );
      return;
    }

    const disk = (stdout.split("\n")[1] || "").replace(/\s+/g, " ").split(" ");
    const usage = disk[4];
    const available = disk[3];

    if (parseInt(usage) < 90) {
      console.log(
        clfdate(),
        "Scheduler: Disk usage check passed! Usage:",
        usage,
        "Space available:",
        available
      );
      return;
    }

    console.log(
      clfdate(),
      "Scheduler: Disk usage check failed! Usage:",
      usage,
      "Space available:",
      available
    );
  });

  console.log(clfdate(), "Scheduled daily subscription lifecycle processing");
  lock.cron(
    "subscription-lifecycle",
    { hour: 9, minute: 0 },
    async function () {
      console.log(clfdate(), "Processing subscription lifecycle changes");
      try {
        await subscriptionLifecycleJob();
      } catch (err) {
        console.log(clfdate(), "Error processing subscription lifecycle", err);
      }
    }
  );

  // Does nothing until the price list offers a currency other than USD
  console.log(clfdate(), "Scheduled monthly check of local prices");
  lock.cron(
    "check-prices",
    { date: 1, hour: 12, minute: 0 },
    async function () {
      try {
        await checkPrices();
      } catch (err) {
        console.log(clfdate(), "Error checking local prices", err);
      }
    }
  );

  // The country database that suggests a currency (helper/geoip). DB-IP
  // publishes a new one at the start of each month. Fetched straight away
  // when it is missing, as on a new host.
  console.log(clfdate(), "Scheduled monthly update of the GeoIP database");
  lock.cron("geoip", { date: 3, hour: 6, minute: 0 }, async function () {
    try {
      await geoipUpdate.update();
    } catch (err) {
      console.log(clfdate(), "Error updating the GeoIP database", err);
    }
  });

  if (!fs.existsSync(geoip.FILE)) {
    geoipUpdate.update().catch(function (err) {
      console.log(clfdate(), "Error downloading the GeoIP database", err);
    });
  }

  // Stripe customers without a Blot user, from the last 7 days. Installs
  // without a Stripe secret skip it.
  if (config.stripe && config.stripe.secret) {
    console.log(
      clfdate(),
      "Scheduled daily check of suspected fraudulent users"
    );
    lock.cron("check-card-testers", { hour: 11, minute: 0 }, async function () {
      console.log(clfdate(), "Checking for potential fraudulent users");

      let customers;

      try {
        customers = await checkCardTesters();
      } catch (err) {
        console.log(
          clfdate(),
          "Error: Checking suspected fraudulent users",
          err
        );
      }

      if (!customers || customers.length === 0) {
        console.log(clfdate(), "No suspected fraudulent users found");
      } else {
        email.SUSPECTED_FRAUD(null, { customers });
      }
    });
  }

  // Renews the wildcard certificate in Redis when it has under 30 days left;
  // a failure is logged here and, if it persists, check-ssl-certificates below
  // emails once the certificate is under 21 days. Installs without a Route 53
  // hosted zone skip it.
  if (config.wildcardSSL.hostedZoneId) {
    console.log(
      clfdate(),
      "Scheduled daily renewal of the wildcard SSL certificate"
    );
    lock.cron("renew-wildcard-ssl", { hour: 1, minute: 0 }, async function () {
      try {
        const result = await renewWildcardSSL();

        if (!result.renewed) {
          console.log(
            clfdate(),
            "Wildcard SSL: certificate has",
            result.daysLeft,
            "days left, not renewing"
          );
        }
      } catch (err) {
        console.error(
          clfdate(),
          "Error: Renewing the wildcard SSL certificate",
          err
        );
      }
    });
  }

  // Emails at 30, 7 and 1 days before the host's reserved instance expires
  console.log(clfdate(), "Scheduled daily check of the reserved instance");
  lock.cron(
    "check-reserved-instance",
    { hour: 12, minute: 30 },
    async function () {
      try {
        const sent = await checkReservedInstance({
          sendEmail: (view) => email.RESERVED_INSTANCE_EXPIRING(null, view),
        });
        if (sent) console.log(clfdate(), "Sent reserved instance reminder");
      } catch (err) {
        console.log(clfdate(), "Error: Checking the reserved instance", err);
      }
    }
  );

  // Emails at 30, 7 and 1 days before the OneDrive app secrets expire
  if (config.onedrive && config.onedrive.client_id) {
    console.log(clfdate(), "Scheduled daily check of the OneDrive secret");
    lock.cron(
      "check-onedrive-secret",
      { hour: 12, minute: 40 },
      async function () {
        try {
          const sent = await checkOneDriveSecret({
            sendEmail: (view) => email.ONEDRIVE_SECRET_EXPIRING(null, view),
          });
          if (sent) console.log(clfdate(), "Sent OneDrive secret reminder");
        } catch (err) {
          console.log(clfdate(), "Error: Checking the OneDrive secret", err);
        }
      }
    );
  }

  console.log(clfdate(), "Scheduled daily check of SSL certificates");
  lock.cron(
    "check-ssl-certificates",
    { hour: 13, minute: 0 },
    async function () {
      console.log(clfdate(), "Checking SSL certificates");

      try {
        const { sent } = await checkSSLCertificates({
          sendEmail: (view) => email.SSL_CERTIFICATE_ISSUES(null, view),
        });

        console.log(
          clfdate(),
          sent
            ? "Sent SSL certificate issues email"
            : "No new SSL certificate issues"
        );
      } catch (err) {
        console.log(clfdate(), "Error: Checking SSL certificates", err);
      }
    }
  );

  // The CDN prototype's sites (#3259): zones, rules, DNS, certificates and
  // the storage cache. Asking the proxy for each site's certificate is also
  // what makes it issue one, ready for a fallback.
  console.log(clfdate(), "Scheduled daily check of CDN sites");
  lock.cron("check-cdn-sites", { hour: 13, minute: 30 }, async function () {
    try {
      const { report, sent } = await require("../helper/cdnSpike/check")({
        sendEmail: (view) => email.CDN_SITE_ISSUES(null, view),
      });
      console.log(
        clfdate(),
        sent
          ? `Sent CDN site issues email (${report.sites.length} sites)`
          : "No CDN site issues"
      );
    } catch (err) {
      console.log(clfdate(), "Error: Checking CDN sites", err);
    }
  });

  // Two minutes after each of the Redis host's 5-minute samples. During a
  // Redis outage this only logs: /redis-health reports the outage itself.
  console.log(clfdate(), "Scheduled check of the Redis host's memory limits");
  lock.cron(
    "check-redis-host",
    "2-59/5 * * * *",
    async function () {
      try {
        const checkedAt = await client.get(REDIS_HOST_CHECKED_AT_KEY);
        const stored = checkedAt === null ? null : Number(checkedAt);
        const redisHostCheckedAt =
          stored === null || Number.isNaN(stored)
            ? redisHostCheckedAtInMemory
            : Math.max(stored, redisHostCheckedAtInMemory || 0);
        const { sent, report } = await checkRedisHost({
          lastCheckAt: redisHostCheckedAt,
          hostMemory: readHostMemory,
          sendEmail: (view) => email.REDIS_HOST_ALERT(null, view),
        });
        redisHostCheckedAtInMemory = report.now;
        try {
          await client.set(REDIS_HOST_CHECKED_AT_KEY, String(report.now));
        } catch (err) {
          console.log(
            clfdate(),
            "Error: Saving Redis host check time",
            err.message
          );
        }
        if (sent) console.log(clfdate(), "Sent Redis host alert email");
      } catch (err) {
        if (isRedisUnavailableError(err)) {
          console.log(clfdate(), "Redis host check skipped: Redis unavailable");
        } else {
          console.log(clfdate(), "Error: Checking Redis host", err);
        }
      }
    },
    { rerunIfKilled: false }
  );

  // The units' OOM kills and memory near the limit, from the host's sampler
  // (config/host/scripts/unit-mem-log.sh), which writes every minute.
  console.log(clfdate(), "Scheduled check of the units' memory");
  lock.cron(
    "check-unit-memory",
    "1-59/5 * * * *",
    async function () {
      try {
        const { sent } = await checkUnitMemory({
          sendEmail: (view) => email.UNIT_MEMORY_ALERT(null, view),
        });
        if (sent) console.log(clfdate(), "Sent unit memory alert email");
      } catch (err) {
        if (isRedisUnavailableError(err)) {
          console.log(
            clfdate(),
            "Unit memory check skipped: Redis unavailable"
          );
        } else {
          console.log(clfdate(), "Error: Checking unit memory", err);
        }
      }
    },
    { rerunIfKilled: false }
  );

  // Git processes running far longer than a push or clone can take belong to
  // a request that is gone. Once a day across all containers (lock.cron).
  console.log(clfdate(), "Scheduled daily check for stuck git processes");
  lock.cron("sweep-git", { hour: 5, minute: 0 }, async function () {
    try {
      const { stuck, sent } = await sweepGit({
        sendEmail: (view) => email.GIT_SWEEP_ALERT(null, view),
      });

      console.log(
        clfdate(),
        "Git: found " + stuck.length + " stuck git processes"
      );
      if (sent) console.log(clfdate(), "Sent git sweep alert email");
    } catch (err) {
      console.log(clfdate(), "Error: Checking for stuck git processes", err);
    }
  });

  // Bunny's Perma-Cache keeps every CDN response until its exact URL is
  // purged, so a folder file's old versions, a deleted blog's files and a
  // changed static file stay public there. Writes, removes, template changes
  // and blog deletion queue their purges, which a worker drains in the
  // background (cdn/purgeQueue). The sweep removes whatever they missed, a
  // week after its last run finished, resuming where it left off after a
  // deploy (storage/sweep). Each runs on whichever process holds its lease.
  // Production only: they need the Bunny API key.
  if (config.environment === "production" && config.bunny.secret) {
    console.log(clfdate(), "Started the background CDN purges and sweep");
    purgeQueue.start();
    sweep.start();
  }

  // config.tmp_directory is on the host's instance store and shared by every
  // container, so it is pruned once a day by whichever container wins the
  // lock.cron run. Should become scope "host" once BLOT_HOST_ID is set and
  // there is more than one host.
  console.log(
    clfdate(),
    "Scheduled daily prune of old files in the tmp directory"
  );
  lock.cron("prune-tmp", { hour: 5, minute: 30 }, async function () {
    try {
      const report = await pruneTmp();

      console.log(
        clfdate(),
        "Tmp: removed",
        report.removed,
        "old entries, freed",
        report.bytes,
        "bytes" + (report.errors ? ", " + report.errors + " errors" : "")
      );
    } catch (err) {
      console.log(clfdate(), "Error: Pruning the tmp directory", err);
    }
  });

  // The git store's sweep, the check of each git blog's copy, and prefixes
  // left by blogs off git. Once a day across all containers (lock.cron); it
  // only touches the bucket and scratch space, so any container can run it.
  console.log(clfdate(), "Scheduled daily git store maintenance");
  lock.cron(
    gitStoreMaintenance.NAME,
    { hour: 6, minute: 0 },
    async function () {
      try {
        await gitStoreMaintenance.job();
      } catch (err) {
        console.log(clfdate(), "Error: Git store maintenance", err);
      }
    }
  );

  // Hourly safety net: re-arms any missing or wrong publication alarm
  console.log(
    clfdate(),
    "Scheduled hourly reconcile of scheduled entry alarms"
  );
  lock.cron(
    "scheduled-entries-reconcile",
    "20 * * * *",
    async function () {
      try {
        const counts = await require("../models/entry/scheduled").reconcile();

        if (counts.set || counts.failed)
          console.log(
            clfdate(),
            "Scheduled entries: reconciled",
            counts.blogs,
            "blogs, set",
            counts.set,
            "alarms" +
              (counts.failed ? ", " + counts.failed + " blogs failed" : "")
          );
      } catch (err) {
        console.log(
          clfdate(),
          "Error: Reconciling scheduled entry alarms",
          err
        );
      }
    },
    { rerunIfKilled: false }
  );

  // Finish blog removals a deploy interrupted
  console.log(clfdate(), "Scheduled resuming of interrupted blog removals");
  // Site exports and uploaded exports are kept for a week (app/export)
  lock.cron("sweep-exports", { hour: 6, minute: 15 }, async function () {
    try {
      const deleted = await require("../export/job").sweep();
      const uploads = await require("../export/imports").sweep();
      console.log(
        clfdate(),
        "Scheduler: deleted",
        deleted,
        "old site exports and",
        uploads,
        "uploaded exports"
      );
    } catch (err) {
      console.error(clfdate(), "Scheduler: error sweeping site exports:", err);
    }
  });

  lock.cron("resume-blog-removal", "*/15 * * * *", async function () {
    try {
      await resumeBlogRemoval();
    } catch (err) {
      console.log(clfdate(), "Error: Resuming blog removals", err);
    }
  });

  console.log(clfdate(), "Scheduled daily check of featured sites");
  lock.cron("check-featured-sites", { hour: 8, minute: 0 }, async function () {
    console.log(clfdate(), "Checking featured sites");
    try {
      await checkFeaturedSites();
      console.log(clfdate(), "Checked featured sites");
    } catch (err) {
      console.log(clfdate(), "Error: Checking featured sites", err);
    }
  });

  // At some point I should check this doesnt consume too much memory
  console.log(clfdate(), "Scheduled daily update email");
  lock.cron("daily-update", { hour: 12, minute: 0 }, async function () {
    console.log(clfdate(), "Generating daily update email...");
    try {
      await dailyUpdate();
      console.log(clfdate(), "Daily update email update was sent.");
    } catch (err) {
      console.log(clfdate(), "Error: Sending the daily update email", err);
    }
  });
};

module.exports.notifyLowDisk = notifyLowDisk;
