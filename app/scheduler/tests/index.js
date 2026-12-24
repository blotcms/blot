describe("scheduler", function () {
  const schedule = require("node-schedule");
  const lock = require("../../helper/lock");
  const client = require("../../models/client");
  const email = require("../../helper/email");
  const User = require("../../models/user");
  const geoipUpdate = require("../../helper/geoip/update");

  const indexPath = require.resolve("../index");

  const JOBS = [
    "disk-usage-report",
    "subscription-lifecycle",
    "check-prices",
    "geoip",
    "check-reserved-instance",
    "check-ssl-certificates",
    "check-redis-host",
    "check-unit-memory",
    "sweep-exports",
    "sweep-git",
    "prune-tmp",
    "git-store-maintenance",
    "check-featured-sites",
    "check-cdn-sites",
    "daily-update",
    "newsletter",
    "subscription-emails",
    "welcome-email-reconcile",
    "scheduled-entries-reconcile",
    "resume-blog-removal",
  ];

  // Jobs that only run when their config is present, like check-onedrive-secret
  function jobsForConfig() {
    const config = require("../../config");
    const jobs = JOBS.slice();
    if (config.stripe && config.stripe.secret) jobs.push("check-card-testers");
    if (config.wildcardSSL && config.wildcardSSL.hostedZoneId)
      jobs.push("renew-wildcard-ssl");
    return jobs;
  }

  describe("registering jobs", function () {
    beforeEach(function () {
      this.jobs = [];

      // lock.cron calls node-schedule itself, so wrap scheduleJob to collect
      // every job created (to cancel them) while still calling through.
      const scheduleJob = schedule.scheduleJob.bind(schedule);
      spyOn(schedule, "scheduleJob").and.callFake((rule, fn) => {
        const job = scheduleJob(rule, fn);
        this.jobs.push(job);
        return job;
      });
      spyOn(lock, "cron").and.callThrough();

      // Startup tasks: don't scan blogs or users
      spyOn(User, "getAllIds").and.callFake(async () => []);
      // Nor download the GeoIP database
      spyOn(geoipUpdate, "update").and.callFake(async () => null);
      delete require.cache[indexPath];
    });

    afterEach(function () {
      this.jobs.forEach((job) => job.cancel());
      delete require.cache[indexPath];
    });

    it("registers each cron job through lock.cron exactly once", function () {
      require("../index")();

      const names = lock.cron.calls.allArgs().map((args) => args[0]);
      expect(names.slice().sort()).toEqual(jobsForConfig().slice().sort());
    });

    it("keeps the every-minute diagnostics job as a plain per-process job", function () {
      require("../index")();

      // Every lock.cron job makes one scheduleJob call, plus the minute job.
      // Left out: helper/lock's own job that re-runs killed fires, which it
      // schedules once per process, so only in the first spec to register.
      const expected = jobsForConfig();
      const rules = schedule.scheduleJob.calls
        .allArgs()
        .filter((args) => !(args[1] && args[1].name === "recover"))
        .map((args) => args[0]);
      expect(rules.length).toEqual(expected.length + 1);
      expect(rules.filter((rule) => rule === "* * * * *").length).toEqual(1);
      expect(
        lock.cron.calls.allArgs().some((args) => args[1] === "* * * * *")
      ).toBe(false);
    });

    it("does not schedule check-card-testers without a Stripe secret", function () {
      const config = require("../../config");
      const secret = config.stripe.secret;

      try {
        for (const unset of ["", undefined]) {
          config.stripe.secret = unset;
          delete require.cache[indexPath];
          lock.cron.calls.reset();
          require("../index")();
          const names = lock.cron.calls.allArgs().map((args) => args[0]);
          expect(names).not.toContain("check-card-testers");
        }
      } finally {
        config.stripe.secret = secret;
      }
    });

    it("does not schedule renew-wildcard-ssl without a hosted zone id", function () {
      const config = require("../../config");
      const hostedZoneId = config.wildcardSSL.hostedZoneId;

      try {
        config.wildcardSSL.hostedZoneId = "";
        require("../index")();
        const names = lock.cron.calls.allArgs().map((args) => args[0]);
        expect(names).not.toContain("renew-wildcard-ssl");
      } finally {
        config.wildcardSSL.hostedZoneId = hostedZoneId;
      }
    });

    it("schedules check-card-testers when Stripe is configured", function () {
      const config = require("../../config");
      const secret = config.stripe.secret;

      try {
        config.stripe.secret = "sk_test_unused";
        require("../index")();
        const names = lock.cron.calls.allArgs().map((args) => args[0]);
        expect(names).toContain("check-card-testers");
      } finally {
        config.stripe.secret = secret;
      }
    });

    it("schedules renew-wildcard-ssl when a hosted zone id is set", function () {
      const config = require("../../config");
      const hostedZoneId = config.wildcardSSL.hostedZoneId;

      try {
        config.wildcardSSL.hostedZoneId = "Z123";
        require("../index")();
        const names = lock.cron.calls.allArgs().map((args) => args[0]);
        expect(names).toContain("renew-wildcard-ssl");
      } finally {
        config.wildcardSSL.hostedZoneId = hostedZoneId;
      }
    });
  });

  describe("notifyLowDisk", function () {
    const KEYS = ["notify:low-disk-space"];
    const GB = 1024 * 1024;
    const disk = (label, available_k, used_percent) => ({
      label,
      available_k,
      used_percent,
      available_human: "x",
    });

    beforeEach(async function () {
      this.notifyLowDisk = require("../index").notifyLowDisk;
      await client.del(KEYS);
      spyOn(email, "WARNING_LOW_DISK_SPACE").and.returnValue(Promise.resolve());
    });

    afterAll(async function () {
      await client.del(KEYS);
    });

    it("sends one email for a low disk however many times it is called", async function () {
      const disks = [disk("instance", 100 * GB, 10), disk("root", 1 * GB, 90)];

      await Promise.all([
        this.notifyLowDisk(disks),
        this.notifyLowDisk(disks),
        this.notifyLowDisk(disks),
      ]);
      await this.notifyLowDisk(disks);

      expect(email.WARNING_LOW_DISK_SPACE.calls.count()).toEqual(1);
      expect(email.WARNING_LOW_DISK_SPACE.calls.argsFor(0)[1].headline).toEqual(
        "Warning: Blot's disk is low on space"
      );
    });

    it("sends nothing when there is room", async function () {
      await this.notifyLowDisk([
        disk("instance", 100 * GB, 10),
        disk("root", 10 * GB, 50),
      ]);

      expect(email.WARNING_LOW_DISK_SPACE).not.toHaveBeenCalled();
    });
  });
});
