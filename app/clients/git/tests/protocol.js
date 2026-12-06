// How a real git client talks to the git client's HTTP endpoint: clone,
// a refused shallow clone, fetch, ls-remote, the protocol versions, and requests which
// git sends gzipped or chunked. Part of the regression suite for the git
// client (#2259): the endpoint is rewritten there, and a stock git client is
// the contract it has to keep.
describe("git client protocol", function () {
  // One blog with some history, which the specs add to but do not rewrite
  require("./setup")({ clone: false, client: true, once: true });

  var crypto = require("crypto");
  var Client = require("./setup/client");
  var helpers = require("./setup/helpers");

  beforeAll(async function () {
    await this.local.commitFiles({ "/protocol/one.txt": "One" });
    await this.local.commitFiles({
      "/protocol/two.txt": "Two",
      "/protocol/nested/three.txt": "Three",
    });
    await this.local.push();
  });

  afterEach(async function () {
    await this.local.expectSynced();
  });

  // Makes a number of (empty) commits one after the other, dated an hour from
  // now if future is true
  async function commitMany(client, prefix, total, future) {
    var date = future ? new Date(Date.now() + 60 * 60 * 1000) : undefined;

    for (var i = 0; i < total; i++) {
      try {
        await client.commit(prefix + " " + i, { allowEmpty: true, date: date });
      } catch (e) {
        var d = {};
        for (var c of [
          ["rev-parse", "HEAD"],
          ["cat-file", "-t", "HEAD"],
          ["count-objects", "-v"],
          ["fsck", "--no-dangling"],
          ["--version"],
          ["config", "--list", "--show-origin"],
        ])
          d[c.join(" ")] = await client.try(c);
        d.ls = await require("child_process")
          .execSync(
            "ls -la " +
              client.directory +
              "/.git " +
              client.directory +
              "/.git/refs/heads; ps aux | grep -c git; df -h /tmp | tail -1"
          )
          .toString();
        console.log("STRESSDIAG " + JSON.stringify(d));
        throw e;
      }
    }
  }

  it("clones", async function () {
    var clone = await this.local.cloneAgain();

    expect(await clone.head()).toBe(await this.local.remoteHead());
    await Client.compareWithBlog(clone.directory, this.blog.id);
  });

  // The git store serves no shallow clones: git reports the store's ERR as
  // a remote error (served/reads.js)
  it("refuses a clone with --depth 1, with a remote error", async function () {
    var directory = this.local.directory + "-shallow";
    var result = await Client.attempt([
      "clone",
      "--depth",
      "1",
      this.local.url,
      directory,
    ]);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/remote error|shallow/i);
  });

  it("clones with a blob filter, whether or not the server supports it", async function () {
    var clone = await this.local.cloneAgain({ args: ["--filter=blob:none"] });

    expect(await clone.head()).toBe(await this.local.remoteHead());
    await Client.compareWithBlog(clone.directory, this.blog.id);
  });

  it("fetches only what is new", async function () {
    var clone = await this.local.cloneAgain();

    await this.local.writeAndPush(
      "/protocol/fetched.txt",
      "Pushed after the clone"
    );

    var fetched = await clone.git(["fetch", "origin"]);

    expect(fetched.code).toBe(0);
    expect(
      (await clone.git(["rev-parse", "origin/master"])).stdout.trim()
    ).toBe(await this.local.remoteHead());

    await clone.git(["merge", "--ff-only", "origin/master"]);
    await Client.compareWithBlog(clone.directory, this.blog.id);
  });

  it("lists refs with ls-remote", async function () {
    var output = (await this.local.git(["ls-remote", "origin"])).stdout;
    var head = await this.local.remoteHead();
    var lines = output.trim().split("\n");

    expect(lines).toContain(head + "\trefs/heads/master");
    expect(lines).toContain(head + "\tHEAD");
  });

  [0, 1, 2].forEach(function (version) {
    it("clones and pushes with protocol version " + version, async function () {
      var clone = await this.local.cloneAgain({
        config: { "protocol.version": String(version) },
      });

      expect(await clone.head()).toBe(await this.local.remoteHead());

      await clone.writeAndPush(
        "/protocol/version-" + version + ".txt",
        "Pushed with version " + version
      );

      expect(
        await helpers.blogHas(this, "/protocol/version-" + version + ".txt")
      ).toBe(true);
      expect(
        (await clone.git(["ls-remote", "origin", "refs/heads/master"])).stdout
      ).toContain(await clone.head());

      // The first clone pulls what the other pushed
      await this.local.pull();
      await this.local.expectSynced();
    });
  });

  for (var rep = 0; rep < 40; rep++)
    it(
      "negotiates a fetch large enough for git to gzip its request " + rep,
      async function () {
        var proxy = await Client.startRecordingProxy(this.server.port);

        try {
          var other = await this.local.cloneAgain({
            url: proxy.rewrite(this.local.url),
          });

          // Many commits on each side which the other does not have, so that the
          // client lists far more than a kilobyte of commits it has. Git offers
          // its commits newest first, so these are dated after the one they share
          // with the server: when they and that one share a second, git offers it
          // among its first few, the server has it, and the whole negotiation
          // fits in one request which can come out under the 1024 bytes git
          // gzips from.
          await commitMany(other, "ours", 120, true);
          await commitMany(this.local, "theirs", 120);
          try {
            await this.local.push();
          } catch (e) {
            var probe = await this.local.cloneAgain();
            var fmt = ["log", "--format=%H %an %cI %s", "-n", "8"];
            var dd = {
              remoteLog: (await probe.try(fmt)).stdout,
              localLog: (await this.local.try(fmt)).stdout,
              localStatus: (await this.local.try(["status", "-sb"])).stdout,
            };
            console.log("STRESSDIAG2 " + JSON.stringify(dd));
            throw e;
          }

          var fetched = await other.git(["fetch", "origin"]);

          expect(fetched.code).toBe(0);
          expect(
            (await other.git(["rev-parse", "origin/master"])).stdout.trim()
          ).toBe(await this.local.remoteHead());

          // The request was in fact compressed
          var gzipped = proxy.requests.filter(function (request) {
            return (
              request.method === "POST" &&
              /git-upload-pack$/.test(request.url) &&
              request.headers["content-encoding"] === "gzip"
            );
          });

          expect(gzipped.length).toBeGreaterThan(0);
        } finally {
          await proxy.close();
        }
      }
    );

  it("pushes more than http.postBuffer, which git sends chunked", async function () {
    var proxy = await Client.startRecordingProxy(this.server.port);

    try {
      var other = await this.local.cloneAgain({
        url: proxy.rewrite(this.local.url),
      });

      // Only for the push: with the setting a clone itself would need a
      // probe request which is not what this spec is about
      other.config = { "http.postBuffer": "65536" };

      // Random bytes do not compress, so the push is as big as the file
      var big = crypto.randomBytes(512 * 1024);

      await other.write("/protocol/big.bin", big);
      await other.commit("Add a big file");
      await other.push();

      expect(await helpers.blogFile(this, "/protocol/big.bin")).toEqual(big);

      var chunked = proxy.requests.filter(function (request) {
        return (
          request.method === "POST" &&
          /git-receive-pack$/.test(request.url) &&
          request.headers["transfer-encoding"] === "chunked"
        );
      });

      expect(chunked.length).toBeGreaterThan(0);

      await this.local.pull();
    } finally {
      await proxy.close();
    }
  });
});
