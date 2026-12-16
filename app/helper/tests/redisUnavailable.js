describe("redisUnavailable", function () {
  const Express = require("express");
  const fetch = require("node-fetch");
  const config = require("../../config");
  const {
    ClientOfflineError,
    ClientClosedError,
    ConnectionTimeoutError,
    SocketClosedUnexpectedlyError,
  } = require("redis");
  const {
    isRedisUnavailableError,
    redisUnavailableHandler,
    markRedisClientError,
  } = require("../redisUnavailable");

  describe("isRedisUnavailableError", function () {
    it("recognises node-redis connectivity errors", function () {
      expect(isRedisUnavailableError(new ClientOfflineError())).toBe(true);
      expect(isRedisUnavailableError(new ClientClosedError())).toBe(true);
      expect(isRedisUnavailableError(new ConnectionTimeoutError())).toBe(true);
      expect(isRedisUnavailableError(new SocketClosedUnexpectedlyError())).toBe(
        true
      );
    });

    it("recognises socket errors aimed at the redis server", function () {
      const err = new Error("connect ECONNREFUSED");
      err.code = "ECONNREFUSED";
      err.port = config.redis.port;
      expect(isRedisUnavailableError(err)).toBe(true);
    });

    it("recognises a refused connection by address and port", function () {
      const err = new Error("connect ECONNREFUSED");
      err.code = "ECONNREFUSED";
      err.address = config.redis.host;
      err.port = config.redis.port;
      expect(isRedisUnavailableError(err)).toBe(true);
    });

    it("matches on port alone when the redis host is a DNS name", function () {
      const original = config.redis.host;
      config.redis.host = "redis";
      try {
        const err = new Error("connect ECONNREFUSED");
        err.code = "ECONNREFUSED";
        err.address = "172.18.0.2";
        err.port = config.redis.port;
        expect(isRedisUnavailableError(err)).toBe(true);
      } finally {
        config.redis.host = original;
      }
    });

    it("ignores lookup failures for other hostnames, even with a DNS redis host", function () {
      const original = config.redis.host;
      config.redis.host = "redis";
      try {
        const err = new Error("getaddrinfo ENOTFOUND api.stripe.com");
        err.code = "ENOTFOUND";
        err.hostname = "api.stripe.com";
        expect(isRedisUnavailableError(err)).toBe(false);

        err.hostname = "redis";
        expect(isRedisUnavailableError(err)).toBe(true);
      } finally {
        config.redis.host = original;
      }
    });

    it("ignores the redis host on another port", function () {
      const err = new Error("connect ECONNREFUSED");
      err.code = "ECONNREFUSED";
      err.address = config.redis.host;
      err.port = Number(config.redis.port) + 1;
      expect(isRedisUnavailableError(err)).toBe(false);
    });

    describe("with a Unix socket", function () {
      const socket = "/run/blot/redis/redis.sock";
      let original;

      beforeEach(function () {
        original = config.redis.socket;
        config.redis.socket = socket;
      });

      afterEach(function () {
        config.redis.socket = original;
      });

      function connectError(code, address) {
        const err = new Error("connect " + code + " " + address);
        err.code = code;
        err.errno = -1;
        err.syscall = "connect";
        err.address = address;
        return err;
      }

      it("recognises connect errors on the configured socket", function () {
        for (const code of [
          "ENOENT",
          "EACCES",
          "ECONNREFUSED",
          "ECONNRESET",
          "EPIPE",
        ]) {
          expect(isRedisUnavailableError(connectError(code, socket))).toBe(
            true
          );
        }
      });

      it("ignores connect errors on another socket", function () {
        for (const code of ["ENOENT", "EACCES", "ECONNREFUSED"]) {
          expect(
            isRedisUnavailableError(connectError(code, "/run/other/other.sock"))
          ).toBe(false);
        }
      });

      it("never mistakes a filesystem error for an outage", function () {
        const missing = new Error(
          "ENOENT: no such file or directory, open '/x'"
        );
        missing.code = "ENOENT";
        missing.errno = -2;
        missing.syscall = "open";
        missing.path = "/x";
        expect(isRedisUnavailableError(missing)).toBe(false);

        // Even one that names the socket as its path, as stat or unlink would
        const stat = new Error("ENOENT: stat");
        stat.code = "ENOENT";
        stat.syscall = "stat";
        stat.path = socket;
        expect(isRedisUnavailableError(stat)).toBe(false);

        const denied = new Error("EACCES: permission denied, open '/x'");
        denied.code = "EACCES";
        denied.path = "/x";
        expect(isRedisUnavailableError(denied)).toBe(false);
      });

      it("no longer counts TCP errors to the redis host and port", function () {
        const err = new Error("connect ECONNREFUSED");
        err.code = "ECONNREFUSED";
        err.address = config.redis.host;
        err.port = config.redis.port;
        expect(isRedisUnavailableError(err)).toBe(false);
      });

      it("recognises a reset reported by a redis client", function () {
        const reset = new Error("read ECONNRESET");
        reset.code = "ECONNRESET";
        markRedisClientError(reset);
        expect(isRedisUnavailableError(reset)).toBe(true);
      });
    });

    it("ignores ENOENT and EACCES when no socket is configured", function () {
      for (const code of ["ENOENT", "EACCES"]) {
        const err = new Error("connect " + code);
        err.code = code;
        err.address = "/run/blot/redis/redis.sock";
        expect(isRedisUnavailableError(err)).toBe(false);
      }
    });

    it("ignores socket errors that do not say where they were headed", function () {
      const err = new Error("read ECONNRESET");
      err.code = "ECONNRESET";
      expect(isRedisUnavailableError(err)).toBe(false);
    });

    it("recognises such a socket error once a redis client has reported it", function () {
      const reset = new Error("read ECONNRESET");
      reset.code = "ECONNRESET";
      const other = new Error("read ECONNRESET");
      other.code = "ECONNRESET";
      markRedisClientError(reset);
      expect(isRedisUnavailableError(reset)).toBe(true);
      expect(isRedisUnavailableError(other)).toBe(false);

      // Reported by a redis client, but not a network failure
      const bug = new TypeError("boom");
      markRedisClientError(bug);
      expect(isRedisUnavailableError(bug)).toBe(false);

      markRedisClientError(null);
    });

    it("ignores socket errors aimed at other servers", function () {
      const err = new Error("connect ECONNREFUSED");
      err.code = "ECONNREFUSED";
      err.port = 1;
      expect(isRedisUnavailableError(err)).toBe(false);
    });

    it("recognises error replies by class, as node-redis raises them", function () {
      // node-redis raises SimpleError (or BlobError), never a bare ErrorReply
      const { SimpleError, BlobError } = require("redis");
      const messages = [
        "LOADING Redis is loading the dataset in memory",
        "MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to 'no'.",
        "READONLY You can't write against a read only replica.",
        "NOREPLICAS Not enough good replicas to write.",
        "OOM command not allowed when used memory > 'maxmemory'.",
        "MISCONF Redis is configured to save RDB snapshots, but it's currently unable to persist to disk.",
      ];
      messages.forEach(function (message) {
        expect(isRedisUnavailableError(new SimpleError(message))).toBe(true);
        expect(isRedisUnavailableError(new BlobError(message))).toBe(true);
      });
    });

    it("recognises a refused write inside EVAL or EVALSHA", function () {
      // As returned by redis 6.2, for redis.call('set', 'k', 'v')
      const { SimpleError } = require("redis");
      const messages = [
        "ERR Error running script (call to f_d223ed8c7345b684e8ed044ed472601f536fa58b): @user_script:1: @user_script: 1: -NOREPLICAS Not enough good replicas to write.",
        "ERR Error running script (call to f_d223ed8c7345b684e8ed044ed472601f536fa58b): @user_script:1: @user_script: 1: -READONLY You can't write against a read only replica.",
        "ERR Error running script (call to f_d223ed8c7345b684e8ed044ed472601f536fa58b): @user_script:1: @user_script: 1: -OOM command not allowed when used memory > 'maxmemory'.",
      ];
      messages.forEach(function (message) {
        expect(isRedisUnavailableError(new SimpleError(message))).toBe(true);
      });
    });

    it("ignores script errors that merely mention a refusal", function () {
      const { SimpleError } = require("redis");
      const messages = [
        "ERR Error running script (call to f_d223ed8c7345b684e8ed044ed472601f536fa58b): @user_script:1: user_script:1: bad READONLY argument",
        "ERR Error running script (call to f_d223ed8c7345b684e8ed044ed472601f536fa58b): @user_script:1: @user_script: 1: -WRONGTYPE Operation against a key holding the wrong kind of value",
        "ERR Error compiling script (new function): user_script:1: -READONLY unexpected symbol",
        "ERR syntax error -READONLY",
      ];
      messages.forEach(function (message) {
        expect(isRedisUnavailableError(new SimpleError(message))).toBe(false);
      });
    });

    it("ignores other error replies", function () {
      const { SimpleError } = require("redis");
      expect(
        isRedisUnavailableError(
          new SimpleError("WRONGTYPE Operation against a key")
        )
      ).toBe(false);
      expect(
        isRedisUnavailableError(new SimpleError("ERR unknown command 'FOO'"))
      ).toBe(false);
      // Also follows syntax errors, so only the reply behind it counts
      expect(
        isRedisUnavailableError(
          new SimpleError(
            "EXECABORT Transaction discarded because of previous errors."
          )
        )
      ).toBe(false);
    });

    it("looks inside the replies of a failed MULTI", function () {
      const { SimpleError, MultiErrorReply } = require("redis");
      expect(
        isRedisUnavailableError(
          new MultiErrorReply(
            ["OK", new SimpleError("OOM command not allowed")],
            [1]
          )
        )
      ).toBe(true);
      expect(
        isRedisUnavailableError(
          new MultiErrorReply(["OK", new SimpleError("WRONGTYPE nope")], [1])
        )
      ).toBe(false);
    });

    it("finds the error inside a wrapper", function () {
      const err = new Error("wrapped", { cause: new ClientOfflineError() });
      expect(isRedisUnavailableError(err)).toBe(true);
    });

    it("ignores unrelated errors", function () {
      expect(isRedisUnavailableError(new Error("nope"))).toBe(false);
      expect(isRedisUnavailableError(null)).toBe(false);
      expect(isRedisUnavailableError("ClientOfflineError")).toBe(false);
    });
  });

  // Puts a real Redis into each state and checks that what node-redis raises
  // is recognised. Building error objects by hand is what hid the original bug
  // (the classifier compared the class name, which is never what node-redis
  // uses). Specs run one at a time against a Redis of their own, and every
  // state is undone afterwards.
  describe("against a redis that rejects writes", function () {
    const redis = require("redis");
    const createRedisClient = require("../../models/redis");
    let admin, client, original;

    // Runs the callback and resolves to the error it rejects with
    async function rejection(fn) {
      try {
        await fn();
      } catch (err) {
        return err;
      }
      throw new Error("Expected the command to be rejected");
    }

    async function redisConfig(name) {
      const reply = await admin.configGet(name);
      return reply[name];
    }

    beforeEach(async function () {
      admin = redis.createClient({
        url: `redis://${config.redis.host}:${config.redis.port}`,
      });
      admin.on("error", function () {});
      await admin.connect();
      client = createRedisClient();
      client.on("error", function () {});
      await client.connect();
      original = {
        minReplicas: await redisConfig("min-replicas-to-write"),
        maxmemory: await redisConfig("maxmemory"),
        policy: await redisConfig("maxmemory-policy"),
        serveStale: await redisConfig("replica-serve-stale-data"),
      };
    });

    afterEach(async function () {
      await admin.sendCommand(["REPLICAOF", "NO", "ONE"]);
      await admin.configSet("min-replicas-to-write", original.minReplicas);
      await admin.configSet("maxmemory", original.maxmemory);
      await admin.configSet("maxmemory-policy", original.policy);
      await admin.configSet("replica-serve-stale-data", original.serveStale);
      await client.destroy();
      await admin.destroy();
    });

    it("recognises NOREPLICAS, the write freeze used during a cutover", async function () {
      await admin.configSet("min-replicas-to-write", "1");

      const err = await rejection(() => client.set("redis-unavailable:a", "1"));
      expect(err.message).toMatch(/^NOREPLICAS/);
      expect(isRedisUnavailableError(err)).toBe(true);

      const multiErr = await rejection(() =>
        client.multi().set("redis-unavailable:a", "1").exec()
      );
      expect(isRedisUnavailableError(multiErr)).toBe(true);
    });

    it("recognises OOM, when maxmemory is reached with noeviction", async function () {
      await admin.configSet("maxmemory-policy", "noeviction");
      await admin.configSet("maxmemory", "1");

      const err = await rejection(() => client.set("redis-unavailable:a", "1"));
      expect(err.message).toMatch(/^OOM/);
      expect(isRedisUnavailableError(err)).toBe(true);
    });

    it("recognises the rejection of a command queued in a transaction, not the EXECABORT", async function () {
      await admin.configSet("maxmemory-policy", "noeviction");
      await client.sendCommand(["MULTI"]);
      await admin.configSet("maxmemory", "1");

      const queued = await rejection(() =>
        client.sendCommand(["SET", "redis-unavailable:a", "1"])
      );
      expect(isRedisUnavailableError(queued)).toBe(true);

      const err = await rejection(() => client.sendCommand(["EXEC"]));
      expect(err.message).toMatch(/^EXECABORT/);
      expect(isRedisUnavailableError(err)).toBe(false);
    });

    // The master is unreachable, so nothing is synced and no data is lost
    it("recognises READONLY, when the host has become a replica", async function () {
      await admin.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);

      const err = await rejection(() => client.set("redis-unavailable:a", "1"));
      expect(err.message).toMatch(/^READONLY/);
      expect(isRedisUnavailableError(err)).toBe(true);
    });

    it("recognises NOREPLICAS and READONLY refusing a write inside a script", async function () {
      const script = "return redis.call('set', KEYS[1], 'v')";
      const sha = await client.scriptLoad(script);
      const key = "redis-unavailable:a";

      await admin.configSet("min-replicas-to-write", "1");
      const noReplicas = await rejection(() =>
        client.eval(script, { keys: [key] })
      );
      expect(noReplicas.message).toMatch(
        /^ERR Error running script.*-NOREPLICAS/
      );
      expect(isRedisUnavailableError(noReplicas)).toBe(true);

      const noReplicasSha = await rejection(() =>
        client.evalSha(sha, { keys: [key] })
      );
      expect(isRedisUnavailableError(noReplicasSha)).toBe(true);

      await admin.configSet("min-replicas-to-write", original.minReplicas);
      await admin.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
      const readOnly = await rejection(() =>
        client.eval(script, { keys: [key] })
      );
      expect(readOnly.message).toMatch(/^ERR Error running script.*-READONLY/);
      expect(isRedisUnavailableError(readOnly)).toBe(true);
    });

    it("recognises MASTERDOWN, when a replica that won't serve stale data has lost its master", async function () {
      await admin.configSet("replica-serve-stale-data", "no");
      await admin.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);

      const err = await rejection(() => client.get("redis-unavailable:a"));
      expect(err.message).toMatch(/^MASTERDOWN/);
      expect(isRedisUnavailableError(err)).toBe(true);
    });

    it("does not mistake an ordinary command error for an outage", async function () {
      await client.set("redis-unavailable:string", "1");

      const err = await rejection(() =>
        client.lPush("redis-unavailable:string", "x")
      );
      expect(err.message).toMatch(/^WRONGTYPE/);
      expect(isRedisUnavailableError(err)).toBe(false);

      await client.del("redis-unavailable:string");
    });
  });

  // Redis resetting the connection (a crash, a firewall) rejects what is in
  // flight with a bare "read ECONNRESET". A proxy stands in for the reset.
  describe("against a connection that is reset", function () {
    const net = require("net");
    let proxy, client, reset;

    beforeEach(async function () {
      const target = { host: config.redis.host, port: config.redis.port };
      reset = false;
      proxy = net.createServer(function (downstream) {
        const upstream = net.connect(target.port, target.host);
        downstream.on("data", function (data) {
          if (reset && /BLPOP/i.test(data.toString())) {
            downstream.resetAndDestroy();
            return upstream.destroy();
          }
          upstream.write(data);
        });
        upstream.on("data", (data) => downstream.write(data));
        downstream.on("error", () => upstream.destroy());
        upstream.on("error", () => downstream.destroy());
      });
      await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));

      // models/redis reads the address when it is loaded
      const modulePath = require.resolve("../../models/redis");
      const original = { host: config.redis.host, port: config.redis.port };
      const cached = require.cache[modulePath];
      config.redis.host = "127.0.0.1";
      config.redis.port = proxy.address().port;
      delete require.cache[modulePath];
      try {
        client = require("../../models/redis")();
      } finally {
        config.redis.host = original.host;
        config.redis.port = original.port;
        if (cached) require.cache[modulePath] = cached;
      }
      client.on("error", function () {});
      await client.connect();
    });

    afterEach(async function () {
      await client.destroy();
      await new Promise((resolve) => proxy.close(resolve));
    });

    it("recognises the command that was in flight", async function () {
      reset = true;
      let err;
      try {
        await client.blPop("redis-unavailable:queue", 5);
      } catch (e) {
        err = e;
      }
      expect(err.code).toBe("ECONNRESET");
      expect(err.port).toBeUndefined();
      expect(isRedisUnavailableError(err)).toBe(true);
    });
  });

  describe("redisUnavailableHandler", function () {
    let server, origin;

    beforeEach(async function () {
      const app = Express();
      app.get("/redis", (req, res, next) => next(new ClientOfflineError()));
      app.get("/other", (req, res, next) => {
        const err = new Error("boom");
        err.status = 418;
        next(err);
      });
      app.use(redisUnavailableHandler);
      app.use((err, req, res, next) =>
        res.status(err.status).send("passed on")
      );
      server = app.listen(0);
      await new Promise((resolve) => server.once("listening", resolve));
      origin = "http://127.0.0.1:" + server.address().port;
    });

    afterEach(async function () {
      await new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    });

    it("responds 503 with a generic page that must not be cached", async function () {
      const res = await fetch(origin + "/redis");
      const body = await res.text();
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("60");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(body).toContain("Temporarily unavailable");
    });

    it("passes other errors on untouched", async function () {
      const res = await fetch(origin + "/other");
      expect(res.status).toBe(418);
      expect(await res.text()).toBe("passed on");
    });
  });
});
