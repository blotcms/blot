describe("git client aborted requests", function () {
  // Sets up a clean test blog (this.blog) for each test,
  // sets the blog's client to git (this.client), then creates
  // a test server with the git client's routes exposed, then
  // cleans everything up when each test has finished.
  require("./setup")();

  const fs = require("fs-extra");
  const http = require("http");
  const net = require("net");
  const url = require("url");
  const crypto = require("crypto");
  const childProcess = require("child_process");
  const spawn = childProcess.spawn;
  const limiter = require("clients/git/limiter");
  const context = require("clients/git/served/context");

  // A client dropping its connection part way through a request once threw an
  // unhandled 'error' event, which killed the whole process (and every other
  // request in flight with it). These specs abort requests of each kind and
  // check the server carries on, and that the store winds down: no place in
  // the git limiter's lanes still held for a client that has gone, and no
  // scratch space still reserved from the store's cache.

  // Roughly 24MB of random (so incompressible) data across a few files.
  const BIG_FILES = 3;
  const BIG_FILE_BYTES = 8 * 1024 * 1024;

  // Let the server notice the dropped connection before we check on it.
  const SETTLE_MS = 1000;

  // How long git has to wind down once its client has gone away. The server
  // closes git's input straight away, so this only needs to cover git
  // noticing, cleaning up and exiting.
  const CLEANUP_MS = 10 * 1000;

  beforeEach(function () {
    const ctx = this;

    ctx.uncaught = [];
    ctx.onUncaught = function (err) {
      ctx.uncaught.push(err);
    };

    // If the server throws an unhandled error the test runner is the process
    // that receives it, so record it here to make the failure explicit.
    process.on("uncaughtException", ctx.onUncaught);

    ctx.proxies = [];
  });

  afterEach(function (done) {
    const ctx = this;

    process.removeListener("uncaughtException", ctx.onUncaught);

    let pending = ctx.proxies.length;

    if (!pending) return done();

    ctx.proxies.forEach(function (proxy) {
      proxy.close(function () {
        if (!--pending) done();
      });
    });
  });

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  // A TCP proxy in front of the test server which destroys the connection
  // once enough bytes have passed through it. This is how we abort a real
  // `git` client part way through a request or response without needing to
  // time a kill of the git process.
  //   fromClient: destroy after this many bytes have been sent to the server
  //   fromServer: destroy after this many bytes have been sent to the client
  function startAbortingProxy(ctx, limits, callback) {
    const sockets = new Set();
    const proxy = net.createServer(function (client) {
      const upstream = net.connect(ctx.server.port, "127.0.0.1");
      let fromClient = 0;
      let fromServer = 0;

      sockets.add(client);
      sockets.add(upstream);

      function abort() {
        client.destroy();
        upstream.destroy();
      }

      client.on("error", function () {});
      upstream.on("error", function () {});

      client.on("data", function (chunk) {
        fromClient += chunk.length;
        if (limits.fromClient && fromClient >= limits.fromClient) {
          proxy.aborted = true;
          return abort();
        }
        upstream.write(chunk);
      });

      upstream.on("data", function (chunk) {
        fromServer += chunk.length;
        if (limits.fromServer && fromServer >= limits.fromServer) {
          proxy.aborted = true;
          return abort();
        }
        client.write(chunk);
      });

      client.on("end", function () {
        upstream.end();
      });
      upstream.on("end", function () {
        client.end();
      });
      client.on("close", function () {
        sockets.delete(client);
        upstream.destroy();
      });
      upstream.on("close", function () {
        sockets.delete(upstream);
        client.destroy();
      });
    });

    proxy.aborted = false;
    proxy.listen(0, "127.0.0.1", function () {
      const originalClose = proxy.close.bind(proxy);

      proxy.close = function (done) {
        sockets.forEach(function (socket) {
          socket.destroy();
        });
        originalClose(done);
      };

      proxy.repoUrl = ctx.repoUrl.replace(
        "127.0.0.1:" + ctx.server.port + "/",
        "127.0.0.1:" + proxy.address().port + "/"
      );

      ctx.proxies.push(proxy);
      callback(null, proxy);
    });
  }

  function startProxy(ctx, limits) {
    return new Promise(function (resolve, reject) {
      startAbortingProxy(ctx, limits, function (err, proxy) {
        if (err) return reject(err);
        resolve(proxy);
      });
    });
  }

  // Runs git, resolving with its exit code and output when it exits.
  function runGit(args, cwd) {
    return new Promise(function (resolve, reject) {
      const child = spawn("git", args, {
        cwd: cwd,
        env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0" }),
      });
      let output = "";
      const timeout = setTimeout(function () {
        child.kill("SIGKILL");
        reject(new Error("git " + args[0] + " did not exit: " + output));
      }, 45 * 1000);

      child.stdout.on("data", function (chunk) {
        output += chunk;
      });
      child.stderr.on("data", function (chunk) {
        output += chunk;
      });
      child.on("error", function (err) {
        clearTimeout(timeout);
        reject(err);
      });
      child.on("close", function (code) {
        clearTimeout(timeout);
        resolve({ code: code, output: output });
      });
    });
  }

  // Commits a few tens of MB of random data to the user's local repo.
  async function commitBigFiles(ctx) {
    for (let i = 0; i < BIG_FILES; i++) {
      await fs.outputFile(
        ctx.repoDirectory + "/big-" + i + ".bin",
        crypto.randomBytes(BIG_FILE_BYTES)
      );
    }

    await ctx.git.add(".");
    await ctx.git.commit("add big files");
  }

  // Sends a request with a Content-Length longer than the body we actually
  // write, then drops the connection while the server is waiting for the rest.
  function sendAbortedPost(ctx, service, body) {
    const parsed = new url.URL(ctx.repoUrl);
    const auth =
      decodeURIComponent(parsed.username) +
      ":" +
      decodeURIComponent(parsed.password);

    return new Promise(function (resolve) {
      const req = http.request({
        method: "POST",
        hostname: "127.0.0.1",
        port: ctx.server.port,
        path: "/clients/git/end/" + ctx.blog.handle + ".git/git-" + service,
        headers: {
          Authorization: "Basic " + Buffer.from(auth).toString("base64"),
          "Content-Type": "application/x-git-" + service + "-request",
          "Content-Length": 10 * 1024 * 1024,
        },
      });

      req.on("error", function () {});
      req.on("response", function (res) {
        res.resume();
      });
      req.on("close", resolve);
      req.write(body);

      // Give the server time to authenticate and start reading the body.
      setTimeout(function () {
        req.destroy();
      }, SETTLE_MS);
    });
  }

  function pktLine(content) {
    return ("0000" + (content.length + 4).toString(16)).slice(-4) + content;
  }

  const ZERO = new Array(41).join("0");
  const SHA = new Array(41).join("a");

  // An aborted request must not leave the store holding a place in a lane of
  // the git limiter (a git command still waiting on a client that has gone)
  // or scratch space reserved from its cache, so wait for it to let go.
  async function expectGitToCleanUp() {
    const deadline = Date.now() + CLEANUP_MS;
    let held;

    do {
      const lanes = limiter.stats();
      held = {
        interactive: lanes.interactive.running,
        background: lanes.background.running,
        reservedBytes: context.cache().stats().reservedBytes,
      };

      if (!held.interactive && !held.background && !held.reservedBytes) break;

      await sleep(250);
    } while (Date.now() < deadline);

    expect(held).toEqual({ interactive: 0, background: 0, reservedBytes: 0 });
  }

  // The server must not have thrown, must have cleaned up after the aborted
  // request, and must still answer a new git client.
  async function expectServerStillWorks(ctx) {
    await sleep(SETTLE_MS);

    expect(ctx.uncaught.map(String)).toEqual([]);

    await expectGitToCleanUp();
    expect(ctx.server.listening).toBe(true);

    const result = await runGit(["ls-remote", ctx.repoUrl], ctx.tmp);

    expect(result.output).not.toMatch(/fatal|error/i);
    expect(result.code).toBe(0);
  }

  it("survives a large branch push aborted part way through", async function () {
    const ctx = this;
    const proxy = await startProxy(ctx, { fromClient: 4 * 1024 * 1024 });

    await commitBigFiles(ctx);

    const result = await runGit(
      ["push", proxy.repoUrl, "HEAD:refs/heads/master"],
      ctx.repoDirectory
    );

    expect(proxy.aborted).toBe(true);
    expect(result.code).not.toBe(0);

    await expectServerStillWorks(ctx);
  });

  it("survives a large tag-only push aborted part way through", async function () {
    const ctx = this;
    const proxy = await startProxy(ctx, { fromClient: 4 * 1024 * 1024 });

    await commitBigFiles(ctx);
    await ctx.git.addTag("v1");

    const result = await runGit(
      ["push", proxy.repoUrl, "refs/tags/v1"],
      ctx.repoDirectory
    );

    expect(proxy.aborted).toBe(true);
    expect(result.code).not.toBe(0);

    await expectServerStillWorks(ctx);
  });

  it("survives a push aborted before its commands could be read", async function () {
    const ctx = this;

    // pushover only identifies the push from the first chunk of the body, so
    // a body that doesn't look like one never reaches a 'push' listener.
    await sendAbortedPost(ctx, "receive-pack", "not a git command");
    await expectServerStillWorks(ctx);
  });

  it("survives an aborted tag push request", async function () {
    const ctx = this;
    const command = ZERO + " " + SHA + " refs/tags/v1\u0000 report-status\n";

    await sendAbortedPost(ctx, "receive-pack", pktLine(command));
    await expectServerStillWorks(ctx);
  });

  it("survives an aborted fetch request", async function () {
    const ctx = this;

    await sendAbortedPost(ctx, "upload-pack", pktLine("want " + SHA + "\n"));
    await expectServerStillWorks(ctx);
  });

  it("survives a clone aborted part way through the download", async function () {
    const ctx = this;
    const proxy = await startProxy(ctx, { fromServer: 2 * 1024 * 1024 });

    await commitBigFiles(ctx);

    // Something large for the server to send
    await ctx.git.push("origin", "HEAD:refs/heads/master");

    const result = await runGit(
      ["clone", proxy.repoUrl, ctx.tmp + "/aborted-clone"],
      ctx.tmp
    );

    expect(proxy.aborted).toBe(true);
    expect(result.code).not.toBe(0);

    await expectServerStillWorks(ctx);
  });
});
