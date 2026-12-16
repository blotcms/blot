const { runChecks } = require("../index");
const checks = require("../checks");
const nodeRole = require("../nodeRole");

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

describe("deploy verify-container", function () {
  it("passes when every check passes", async function () {
    const result = await runChecks(
      [
        { name: "a", run: async () => "fine" },
        { name: "b", run: () => "also fine" },
      ],
      {}
    );

    expect(result.ok).toBe(true);
    expect(result.report).toContain("PASS  a: fine");
    expect(result.report).toContain("PASS  b: also fine");
  });

  it("fails, but still runs the remaining checks, when one throws", async function () {
    let ran = false;
    const result = await runChecks(
      [
        {
          name: "broken",
          run: async () => {
            throw new Error("boom");
          },
        },
        {
          name: "after",
          run: async () => {
            ran = true;
            return "ok";
          },
        },
      ],
      {}
    );

    expect(result.ok).toBe(false);
    expect(result.report).toContain("FAIL  broken: boom");
    expect(result.report).toContain("PASS  after: ok");
    expect(ran).toBe(true);
  });

  it("fails a check that hangs", async function () {
    const result = await runChecks(
      [{ name: "hangs", run: () => new Promise(() => {}) }],
      {},
      20
    );

    expect(result.ok).toBe(false);
    expect(result.report).toContain("FAIL  hangs: timed out");
  });

  it("gives every real check a name and a run function", function () {
    for (const check of checks) {
      expect(typeof check.name).toBe("string");
      expect(typeof check.run).toBe("function");
    }
  });

  it("writes to Redis unless told to skip that, for a read-only replica", async function () {
    const check = checks.find((c) => c.name === "redis read/write");
    const readOnly = {
      ping: async () => "PONG",
      set: async () => {
        throw new Error(
          "READONLY You can't write against a read only replica."
        );
      },
    };

    expect((await rejection(check.run({ redis: readOnly }))).message).toContain(
      "READONLY"
    );
    expect(
      await check.run({ redis: readOnly, skipRedisWrite: true })
    ).toContain("write skipped");
  });

  it("skips the sandbox check unless the host turned the sandbox on", async function () {
    const check = checks.find((c) => c.name === "sandbox");
    const socket = process.env.BLOT_SANDBOX_SOCKET;
    delete process.env.BLOT_SANDBOX_SOCKET;

    try {
      expect(await check.run({})).toMatch(/^skipped/);
    } finally {
      if (socket !== undefined) process.env.BLOT_SANDBOX_SOCKET = socket;
    }
  });

  it("skips the host firewall check outside a unit", async function () {
    const check = checks.find((c) => c.name === "host firewall");
    const unit = process.env.BLOT_UNIT;
    delete process.env.BLOT_UNIT;

    try {
      expect(await check.run({})).toMatch(/^skipped/);
    } finally {
      if (unit !== undefined) process.env.BLOT_UNIT = unit;
    }
  });

  it("passes the storage bucket check against a reachable bucket and fails without one", async function () {
    const config = require("../../../../app/config");
    const check = checks.find((c) => c.name === "storage bucket reachable");

    expect(await check.run({ config })).toContain(config.storage.bucket);

    const bucket = config.storage.bucket;
    config.storage.bucket = "";

    try {
      const error = await rejection(check.run({ config }));
      expect(error && error.message).toMatch(/BLOT_STORAGE_BUCKET is not set/);
    } finally {
      config.storage.bucket = bucket;
    }
  });

  it("fails the release ID check on a mismatch", async function () {
    const releaseCheck = checks.find((c) => c.name === "release ID");
    const original = process.env.BLOT_RELEASE_ID;
    process.env.BLOT_RELEASE_ID = "abc";

    try {
      expect(
        await rejection(releaseCheck.run({ expectedRelease: "def" }))
      ).not.toBe(null);
      expect(
        await rejection(releaseCheck.run({ expectedRelease: "abc" }))
      ).toBe(null);
    } finally {
      if (original === undefined) delete process.env.BLOT_RELEASE_ID;
      else process.env.BLOT_RELEASE_ID = original;
    }
  });

  it("checks the data directory is writable", async function () {
    const dataCheck = checks.find((c) => c.name === "data directory writable");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-"));

    try {
      expect(
        await rejection(dataCheck.run({ config: { data_directory: dir } }))
      ).toBe(null);
      expect(
        await rejection(
          dataCheck.run({
            config: { data_directory: path.join(dir, "missing") },
          })
        )
      ).not.toBe(null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops running checks once the deadline has passed", async function () {
    let ran = false;
    const result = await runChecks(
      [{ name: "late", run: async () => (ran = true) }],
      {},
      10,
      Date.now() - 1
    );

    expect(result.ok).toBe(false);
    expect(result.report).toContain("FAIL  late: not run, ran out of time");
    expect(ran).toBe(false);
  });

  describe("http checks", function () {
    const http = require("http");
    const page = "<html>" + "x".repeat(600) + "</html>";
    let server, config, seenHosts;

    beforeEach(function (done) {
      seenHosts = [];
      server = http.createServer((req, res) => {
        seenHosts.push(req.headers.host);
        if (req.url === "/sites/log-in") return res.end(page);
        if (req.headers.host.startsWith("preview-of-wireframe-on-david.")) {
          return res.end(page);
        }
        res.statusCode = 404;
        res.end("not found");
      });
      server.listen(0, "127.0.0.1", () => {
        config = { host: "blot.test", port: server.address().port };
        done();
      });
    });

    afterEach(function (done) {
      server.close(done);
    });

    const find = (name) => checks.find((c) => c.name === name);

    it("renders the canary blog by its preview host", async function () {
      expect(await rejection(find("canary blog render").run({ config }))).toBe(
        null
      );
      expect(seenHosts).toEqual(["preview-of-wireframe-on-david.blot.test"]);
    });

    it("fails the canary when the host is unknown", async function () {
      config.host = "other.test";
      server.removeAllListeners("request");
      server.on("request", (req, res) => {
        res.statusCode = 404;
        res.end("no blog");
      });
      const err = await rejection(find("canary blog render").run({ config }));
      expect(err.message).toMatch(/returned 404/);
    });

    it("renders the dashboard log-in page", async function () {
      expect(
        await rejection(find("dashboard log-in render").run({ config }))
      ).toBe(null);
    });

    it("fails when the container isn't listening", async function () {
      config.port = 1;
      expect(
        await rejection(find("dashboard log-in render").run({ config }))
      ).not.toBe(null);
    });
  });

  describe("nodeRole", function () {
    it("finds node-a by its relative script path", function () {
      expect(nodeRole("node\0app/index.js\0")).toBe("node-a");
    });

    it("finds node-b by its absolute script path and heap flag", function () {
      expect(
        nodeRole(
          "/usr/local/bin/node\0--max-old-space-size=1024\0/usr/src/app/app/index.js\0"
        )
      ).toBe("node-b");
    });

    it("ignores other processes", function () {
      expect(nodeRole("node\0scripts/foo.js\0")).toBe(null);
      expect(nodeRole("nginx: master process\0")).toBe(null);
      expect(nodeRole("")).toBe(null);
    });
  });
});
