// IMPLEMENTATION-SPECIFIC. served/materialize.js brings a blog folder from one
// commit to another by reading the git store. The specs that go through a
// real git client and a sync are in sync-paths.js and sync-history.js; these
// call it directly, with history made by plumbing in a scratch repository and
// imported into a store, so that it can hold what a push is no longer allowed
// to: paths a real client would not send, and shapes that some filesystems
// cannot show at once (names that differ by case).
describe("git client: materialize", function () {
  // A real blog: materialize writes its folder through storage/folder, by
  // blog ID, and the specs look at it the same way.
  global.test.blog();

  const fs = require("fs-extra");
  const os = require("os");
  const crypto = require("crypto");
  const path = require("path");
  const { execFile } = require("child_process");
  const materialize = require("../served/materialize");
  const importRepo = require("../store/import");
  const storage = require("../../../storage/folder");
  const folder = require("./setup/folder");
  const {
    createCache,
    createMemoryStore,
    createFsStore,
    createReader,
    manifest,
  } = require("../store");

  const EMPTY_TREE = materialize.EMPTY_TREE;
  const IDENTITY = {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  beforeEach(async function () {
    this.tmp = await fs.mkdtemp(os.tmpdir() + "/materialize-");
    this.directory = this.tmp + "/repo.git";
    this.outside = this.tmp + "/outside";
    this.index = this.tmp + "/index";
    this.logs = [];
    this.head = null;
    this.caches = [];

    await fs.mkdirs(this.outside);
    await fs.mkdirs(this.directory);
    await run(this, ["init", "--bare", "--quiet"]);
  });

  afterEach(async function () {
    // A cache publishes its counts and walks its directory in the background,
    // so it is closed, which waits for that, before its directory is removed
    await Promise.all(this.caches.map((cache) => cache.close()));
    await fs.remove(this.tmp);
  });

  // Runs git in the repository, resolving with its output as text
  function run(spec, args, input, env) {
    return new Promise(function (resolve, reject) {
      const child = execFile(
        "git",
        args,
        {
          cwd: spec.directory,
          env: Object.assign(
            {},
            process.env,
            { GIT_DIR: spec.directory },
            IDENTITY,
            env
          ),
          maxBuffer: 64 * 1024 * 1024,
        },
        function (err, stdout, stderr) {
          if (err) return reject(new Error(err.message + stderr));
          resolve(stdout.trim());
        }
      );

      // git may exit without reading its input
      child.stdin.on("error", function () {});
      child.stdin.end(input);
    });
  }

  function write(spec, contents) {
    return run(spec, ["hash-object", "-w", "--stdin"], contents);
  }

  function commitTree(spec, tree) {
    return run(
      spec,
      ["commit-tree", tree, "-m", "commit"].concat(
        spec.head ? ["-p", spec.head] : []
      )
    ).then(function (commit) {
      spec.head = commit;
      return commit;
    });
  }

  // Makes a commit on top of the last one made, from changes to its files:
  //
  //   { "a.txt": "contents", "gone.txt": null,
  //     "run.sh": { contents: "#!/bin/sh", mode: "100755" } }
  //
  // A directory in the way of a file, or the reverse, is replaced.
  async function commit(spec, changes) {
    // update-index wants a work tree, though it does not read it here
    const env = { GIT_INDEX_FILE: spec.index, GIT_WORK_TREE: spec.outside };

    for (const name of Object.keys(changes)) {
      const change = changes[name];

      if (change === null) {
        await run(
          spec,
          ["update-index", "--force-remove", "-z", "--stdin"],
          name + "\0",
          env
        );
        continue;
      }

      const mode = change.mode || "100644";
      const oid = await write(
        spec,
        change.contents === undefined ? change : change.contents
      );

      await run(
        spec,
        ["update-index", "--add", "--replace", "-z", "--index-info"],
        mode + " " + oid + "\t" + name + "\0",
        env
      );
    }

    return commitTree(spec, await run(spec, ["write-tree"], "", env));
  }

  // A commit of exactly the tree described, for names which `update-index`
  // refuses. A tree is { name: contents-or-tree }, names may be Buffers.
  async function commitExactly(spec, tree) {
    async function build(entries) {
      const records = [];

      for (const name of Object.keys(entries)) {
        const entry = entries[name];
        const isTree = typeof entry === "object" && !Buffer.isBuffer(entry);
        const oid = isTree ? await build(entry) : await write(spec, entry);

        records.push(
          Buffer.from((isTree ? "040000 tree " : "100644 blob ") + oid + "\t")
        );
        records.push(Buffer.from(name, "latin1"));
        records.push(Buffer.from([0]));
      }

      return run(spec, ["mktree", "-z"], Buffer.concat(records));
    }

    return commitTree(spec, await build(tree));
  }

  // The repository's history in a store of its own: master at the last
  // commit made, which every commit made is an ancestor of
  async function load(spec, store) {
    if (spec.head)
      await run(spec, ["update-ref", "refs/heads/master", spec.head]);

    store = store || createMemoryStore();

    const cache = createCache({
      dir: spec.tmp + "/cache-" + crypto.randomBytes(4).toString("hex"),
      maxBytes: 256 * 1024 * 1024,
    });

    spec.caches.push(cache);

    if (spec.head)
      await importRepo({
        store: store,
        cache: cache,
        lock: (fn) => fn(),
        gitDir: spec.directory,
        scratchDir: spec.tmp + "/scratch",
      });

    return { store: store, cache: cache };
  }

  // Brings the folder from one commit to another, resolving with the paths.
  // options: failing, blob IDs whose read fails, and materialize's retry and
  // failed.
  async function apply(spec, from, to, options = {}) {
    const { store, cache } = await load(spec);
    const current = await manifest.read(store);
    let reader = createReader({
      store: store,
      cache: cache,
      manifest: current,
      scratch: cache,
    });

    if (options.failing || options.breaking) {
      const real = reader;
      reader = Object.assign({}, real, {
        async stream(oid, ...rest) {
          if ((options.failing || []).includes(oid))
            throw Object.assign(new Error("Could not read " + oid), {
              code: "EIO",
            });
          const found = await real.stream(oid, ...rest);
          if (!found || !(options.breaking || []).includes(oid)) return found;
          // Its first chunk, then a failed read
          return Object.assign({}, found, {
            data: (async function* () {
              for await (const chunk of found.data) {
                yield chunk;
                break;
              }
              throw Object.assign(new Error("Could not read " + oid), {
                code: "EIO",
              });
            })(),
          });
        },
      });
    }

    // The reader's scratch space, for a spec to watch
    if (spec.watchScratch) spec.watchScratch(cache);

    return materialize({
      blogID: spec.blog.id,
      reader: reader,
      from: from,
      to: to,
      log: function (message) {
        spec.logs.push(message);
      },
      retry: options.retry,
      failed: options.failed,
    });
  }

  // What applying a commit adds to the resident memory of a node process which
  // does nothing else, at its peak. This process cannot measure it. Each chunk
  // read from the store is a Buffer outside the heap, and it stays resident,
  // though written and dead, until a GC. Once a long run has grown the young
  // generation only V8's 64 MiB limit on external memory prompts one, so here
  // that much garbage piles up or not depending on the specs that ran first. A
  // 1 MiB semi-space collects the chunks every few MiB, whatever the size of
  // the file, and the sampler collects before each sample, so the peak counts
  // only what is still referenced. The store is a directory, which the child opens.
  const MEASURE_MEMORY = `
    var [materialize, store, directory, cacheDirectory, blogID, from, to, folderModule] = process.argv.slice(1);
    var { createCache, createReader, createFsStore, manifest } = require(store);
    var objects = createFsStore({ root: directory });
    var cache = createCache({ dir: cacheDirectory, maxBytes: 256 * 1024 * 1024 });
    // Load what writing the folder needs (config, S3, Redis) before measuring,
    // so the growth is the file passing through and not the modules
    var run = require(materialize);

    // One small write and removal loads the S3 client and opens its connection
    var folder = require(folderModule);

    folder.write(blogID, "/warmup.txt", "x").then(function () {
      return folder.remove(blogID, "/warmup.txt");
    }).then(function () {
      return manifest.read(objects);
    }).then(function (current) {
      var reader = createReader({ store: objects, cache: cache, manifest: current, scratch: cache });
      var before = process.memoryUsage().rss;
      var peak = before;
      // A sample above the peak is collected and taken again: dead chunks are
      // not what is measured, and a file held whole is live, so it still counts
      var timer = setInterval(function () {
        if (process.memoryUsage().rss <= peak) return;
        global.gc();
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 5);

      return run({ blogID: blogID, reader: reader, from: from, to: to }).then(function () {
        clearInterval(timer);
        // Writing the folder opens connections to S3 and Redis, which would keep
        // this process (and the spec waiting on it) alive: exit once printed
        process.stdout.write(String(peak - before), function () {
          process.exit(0);
        });
      });
    }).catch(function (err) {
      console.error(err);
      process.exit(1);
    });
  `;

  async function memoryGrowth(spec, from, to) {
    const directory = spec.tmp + "/fs-store";

    await load(spec, createFsStore({ root: directory }));

    return new Promise(function (resolve, reject) {
      execFile(
        process.execPath,
        [
          "--max-semi-space-size=1",
          "--expose-gc",
          "-e",
          MEASURE_MEMORY,
          require.resolve("../served/materialize"),
          path.dirname(require.resolve("../store")),
          directory,
          spec.tmp + "/child-cache",
          spec.blog.id,
          from,
          to,
          require.resolve("../../../storage/folder"),
        ],
        function (err, stdout, stderr) {
          if (err) return reject(new Error(err.message + stderr));
          resolve(Number(stdout));
        }
      );
    });
  }

  // Everything in the blog folder as { "relative/path": Buffer }, with its
  // directories as "relative/path/": true, through storage/folder
  async function listBlog(spec) {
    const found = {};

    for await (const entry of storage.walk(spec.blog.id, "/", {
      directories: true,
    })) {
      const name = entry.slice(1).replace(/\/$/, "");
      if (await folder.isDirectory(spec.blog.id, entry))
        found[name + "/"] = true;
      else found[name] = await storage.read(spec.blog.id, entry);
    }

    return found;
  }

  // Everything below a directory on disk (outside the blog folder), in the
  // same shape
  async function list(directory, prefix) {
    const found = {};

    prefix = prefix || "";

    for (const name of await fs.readdir(directory)) {
      const stat = await fs.lstat(path.join(directory, name));

      if (stat.isDirectory()) {
        found[prefix + name + "/"] = true;
        Object.assign(
          found,
          await list(path.join(directory, name), prefix + name + "/")
        );
      } else {
        found[prefix + name] = await fs.readFile(path.join(directory, name));
      }
    }

    return found;
  }

  it("writes the files of a first sync, from nothing", async function () {
    const first = await commit(this, {
      "a.txt": "A",
      "nested/deeper/b.txt": "B",
      "empty.txt": "",
    });

    expect(await apply(this, EMPTY_TREE, first)).toEqual([
      "a.txt",
      "empty.txt",
      "nested/deeper/b.txt",
    ]);
    expect(await listBlog(this)).toEqual({
      "a.txt": Buffer.from("A"),
      "empty.txt": Buffer.from(""),
      "nested/": true,
      "nested/deeper/": true,
      "nested/deeper/b.txt": Buffer.from("B"),
    });
  });

  it("writes nothing for an empty first sync", async function () {
    const first = await commit(this, {});

    expect(await apply(this, EMPTY_TREE, first)).toEqual([]);
    expect(await listBlog(this)).toEqual({});
  });

  it("touches only the paths that changed", async function () {
    const first = await commit(this, {
      "same.txt": "Same",
      "changed.txt": "Before",
    });

    await apply(this, EMPTY_TREE, first);

    // Changes made in the folder by something other than a sync are left,
    // however wrong they are: a resync repairs them
    await folder.write(this.blog.id, "/same.txt", "Drifted");
    await folder.write(this.blog.id, "/untracked.txt", "Not in the repository");

    const second = await commit(this, {
      "changed.txt": "After",
      "added.txt": "Added",
    });

    expect((await apply(this, first, second)).sort()).toEqual([
      "added.txt",
      "changed.txt",
    ]);
    expect(await listBlog(this)).toEqual({
      "same.txt": Buffer.from("Drifted"),
      "untracked.txt": Buffer.from("Not in the repository"),
      "changed.txt": Buffer.from("After"),
      "added.txt": Buffer.from("Added"),
    });
  });

  it("removes deleted files and the directories they leave empty", async function () {
    const first = await commit(this, {
      "top/only/deep/file.txt": "Only",
      "top/sibling.txt": "Stays",
      "kept.txt": "Kept",
    });

    await apply(this, EMPTY_TREE, first);
    await storage.mkdir(this.blog.id, "/was-already-empty");

    const second = await commit(this, { "top/only/deep/file.txt": null });

    expect(await apply(this, first, second)).toEqual([
      "top/only/deep/file.txt",
    ]);
    expect(await listBlog(this)).toEqual({
      "top/": true,
      "top/sibling.txt": Buffer.from("Stays"),
      "kept.txt": Buffer.from("Kept"),
      "was-already-empty/": true,
    });
  });

  it("passes on a symbolic link deleted from the repository, which it never wrote", async function () {
    const first = await commit(this, {
      "kept.txt": "Kept",
      "link.txt": { contents: "kept.txt", mode: "120000" },
    });

    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, { "link.txt": null });

    expect(await apply(this, first, second)).toEqual(["link.txt"]);
    expect(await listBlog(this)).toEqual({ "kept.txt": Buffer.from("Kept") });
  });

  it("applies a rename", async function () {
    const first = await commit(this, {
      "old/name.txt": "Contents",
      "other.txt": "Other",
    });

    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, {
      "old/name.txt": null,
      "new/name.txt": "Contents",
    });

    expect((await apply(this, first, second)).sort()).toEqual([
      "new/name.txt",
      "old/name.txt",
    ]);
    expect(await listBlog(this)).toEqual({
      "new/": true,
      "new/name.txt": Buffer.from("Contents"),
      "other.txt": Buffer.from("Other"),
    });
  });

  it("replaces a file with a directory of the same name", async function () {
    const first = await commit(this, { swap: "A file" });

    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, {
      swap: null,
      "swap/inner.txt": "In a directory",
    });

    await apply(this, first, second);

    expect(await listBlog(this)).toEqual({
      "swap/": true,
      "swap/inner.txt": Buffer.from("In a directory"),
    });
  });

  it("replaces a directory with a file of the same name", async function () {
    const first = await commit(this, {
      "swap/one.txt": "One",
      "swap/two/three.txt": "Three",
    });

    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, {
      "swap/one.txt": null,
      "swap/two/three.txt": null,
      swap: "A file",
    });

    await apply(this, first, second);

    expect(await listBlog(this)).toEqual({ swap: Buffer.from("A file") });
  });

  it("handles a rename which only changes the case of the name", async function () {
    const first = await commit(this, {
      "Readme.txt": "Contents",
      "Dir/File.txt": "Nested",
    });

    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, {
      "Readme.txt": null,
      "readme.txt": "Contents",
      "Dir/File.txt": null,
      "dir/file.txt": "Nested",
    });

    await apply(this, first, second);

    // On any filesystem the old names have to be gone before the new ones
    // are written
    expect(await folder.names(this.blog.id, "/")).toEqual([
      "dir",
      "readme.txt",
    ]);
    expect(await folder.names(this.blog.id, "/dir")).toEqual(["file.txt"]);
  });

  it("keeps non-ASCII names, names with spaces and names that need quoting", async function () {
    const names = {
      "日本語/こんにちは 世界.txt": "Japanese",
      "café/crème  brûlée.txt": "Accents and two spaces",
      'emoji 🎉/it\'s "quoted" $(echo).txt': "Emoji and quotes",
      "tab\tand\nnewline.txt": "Control characters",
    };
    const first = await commit(this, names);

    expect((await apply(this, EMPTY_TREE, first)).sort()).toEqual(
      Object.keys(names).sort()
    );

    for (const name of Object.keys(names))
      expect(await folder.read(this.blog.id, "/" + name)).toEqual(
        Buffer.from(names[name])
      );
  });

  it("skips a name which is not valid UTF-8", async function () {
    const first = await commitExactly(this, {
      "b\xff.txt": "Not text",
      "fine.txt": "Fine",
    });

    expect(await apply(this, EMPTY_TREE, first)).toEqual(["fine.txt"]);
    expect(await listBlog(this)).toEqual({ "fine.txt": Buffer.from("Fine") });
    expect(this.logs.join("\n")).toContain("not safe to write");
  });

  // The blog folder has no executable bit (storage/folder), so an executable
  // file is written like any other, and a change of mode alone rewrites it
  it("writes executable files, and passes on a change of mode alone", async function () {
    const first = await commit(this, {
      "run.sh": { contents: "#!/bin/sh\n", mode: "100755" },
      "plain.txt": "Plain",
    });

    expect(await apply(this, EMPTY_TREE, first)).toEqual([
      "plain.txt",
      "run.sh",
    ]);
    expect(await listBlog(this)).toEqual({
      "plain.txt": Buffer.from("Plain"),
      "run.sh": Buffer.from("#!/bin/sh\n"),
    });

    // Only the modes change, in both directions at once
    const second = await commit(this, {
      "run.sh": { contents: "#!/bin/sh\n", mode: "100644" },
      "plain.txt": { contents: "Plain", mode: "100755" },
    });

    expect(await apply(this, first, second)).toEqual(["plain.txt", "run.sh"]);
    expect(await listBlog(this)).toEqual({
      "plain.txt": Buffer.from("Plain"),
      "run.sh": Buffer.from("#!/bin/sh\n"),
    });
  });

  // storage/folder names files in NFC. A name committed in NFD is written
  // under its NFC name, and a later change, rename or removal of that NFD
  // name in git acts on the same file, leaving nothing behind.
  describe("a name which is not in NFC", function () {
    const nfd = "cafe\u0301";
    const nfc = nfd.normalize("NFC");

    it("is written, changed and removed under its NFC name", async function () {
      expect(nfd).not.toBe(nfc);

      const first = await commit(this, {
        [nfd + "/" + nfd + ".txt"]: "First",
        "kept.txt": "Kept",
      });

      // In git's order, by the committed bytes
      expect(await apply(this, EMPTY_TREE, first)).toEqual([
        nfc + "/" + nfc + ".txt",
        "kept.txt",
      ]);

      // Names as they are on disk: only the NFC spelling is there
      expect(await folder.names(this.blog.id, "/")).toEqual(
        ["kept.txt", nfc].sort()
      );
      expect(await folder.names(this.blog.id, "/" + nfc)).toEqual([
        nfc + ".txt",
      ]);
      expect(
        (
          await folder.read(this.blog.id, "/" + nfc + "/" + nfc + ".txt")
        ).toString()
      ).toBe("First");

      const second = await commit(this, {
        [nfd + "/" + nfd + ".txt"]: "Second",
      });

      expect(await apply(this, first, second)).toEqual([
        nfc + "/" + nfc + ".txt",
      ]);
      expect(await listBlog(this)).toEqual({
        "kept.txt": Buffer.from("Kept"),
        [nfc + "/"]: true,
        [nfc + "/" + nfc + ".txt"]: Buffer.from("Second"),
      });

      const third = await commit(this, { [nfd + "/" + nfd + ".txt"]: null });

      expect(await apply(this, second, third)).toEqual([
        nfc + "/" + nfc + ".txt",
      ]);
      expect(await listBlog(this)).toEqual({ "kept.txt": Buffer.from("Kept") });
    });

    it("is renamed to its NFC form without losing the file", async function () {
      const first = await commit(this, { [nfd + ".txt"]: "Contents" });

      await apply(this, EMPTY_TREE, first);

      // The removal of the NFD name comes first, then the write of the NFC one
      const second = await commit(this, {
        [nfd + ".txt"]: null,
        [nfc + ".txt"]: "Contents",
      });

      await apply(this, first, second);

      expect(await listBlog(this)).toEqual({
        [nfc + ".txt"]: Buffer.from("Contents"),
      });

      const third = await commit(this, { [nfc + ".txt"]: null });

      await apply(this, second, third);

      expect(await listBlog(this)).toEqual({});
    });
  });

  it("writes the same blob to several paths", async function () {
    const first = await commit(this, {
      "one.txt": "Same",
      "two/copy.txt": "Same",
      "three.txt": "Same",
    });

    await apply(this, EMPTY_TREE, first);

    expect(await listBlog(this)).toEqual({
      "one.txt": Buffer.from("Same"),
      "two/": true,
      "two/copy.txt": Buffer.from("Same"),
      "three.txt": Buffer.from("Same"),
    });
  });

  // Each write held for a moment, so writes running at once overlap. Resolves
  // the most that were running at once, and counts storage.mkdir's calls.
  function watchWrites(spec) {
    const write = storage.write;
    const mkdir = storage.mkdir;
    let running = 0;

    spec.mostAtOnce = 0;
    spec.made = {};

    spyOn(storage, "write").and.callFake(async function () {
      running++;
      spec.mostAtOnce = Math.max(spec.mostAtOnce, running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return await write.apply(storage, arguments);
      } finally {
        running--;
      }
    });

    spyOn(storage, "mkdir").and.callFake(function (blogID, directory) {
      spec.made[directory] = (spec.made[directory] || 0) + 1;
      return mkdir.apply(storage, arguments);
    });
  }

  it("writes several files at once, making each directory once", async function () {
    const changes = {};
    const expected = { "posts/": true };

    for (let i = 0; i < 30; i++) {
      const name = "posts/" + (i % 3) + "/post-" + i + ".txt";
      changes[name] = "Post " + i;
      expected[name] = Buffer.from("Post " + i);
      expected["posts/" + (i % 3) + "/"] = true;
    }

    const first = await commit(this, changes);

    // A file in the way of the directory every write needs, which only one
    // of them may clear
    await folder.write(this.blog.id, "/posts", "In the way");
    watchWrites(this);

    expect((await apply(this, EMPTY_TREE, first)).length).toBe(30);
    expect(await listBlog(this)).toEqual(expected);
    expect(this.mostAtOnce).toBeGreaterThan(1);
    expect(this.mostAtOnce).toBeLessThanOrEqual(materialize.WRITE_CONCURRENCY);
    expect(this.made).toEqual({
      "/posts": 1,
      "/posts/0": 1,
      "/posts/1": 1,
      "/posts/2": 1,
    });
    expect(this.logs).toContain(
      'Applied from the store: {"written":30,"unchanged":0,"moved":0,"removed":0}'
    );
  });

  it("writes one file at a time when two names differ only in case", async function () {
    const first = await commitExactly(this, {
      "a.txt": "Lower",
      "A.txt": "Upper",
      "b.txt": "B",
      "c.txt": "C",
    });

    watchWrites(this);
    await apply(this, EMPTY_TREE, first);

    expect(this.mostAtOnce).toBe(1);
    expect(await listBlog(this)).toEqual({
      "A.txt": Buffer.from("Upper"),
      "a.txt": Buffer.from("Lower"),
      "b.txt": Buffer.from("B"),
      "c.txt": Buffer.from("C"),
    });
  });

  // Three spellings of one name once in NFC, written in tree order: a
  // directory, then a file in its place, then the directory again. Each write
  // has to find the folder as the one before left it.
  // The three names below look alike but are A with a combining ring (NFD),
  // U+00C5 (NFC) and U+212B, the Angstrom sign: keep their bytes.
  it("checks each directory afresh when a file replaces one in the same run", async function () {
    const first = await commit(this, {
      "Å/one.txt": "One",
      Å: "File",
      "Å/two.txt": "Two",
    });

    watchWrites(this);
    await apply(this, EMPTY_TREE, first);

    expect(this.mostAtOnce).toBe(1);
    expect(await folder.read(this.blog.id, "/Å/two.txt")).toEqual(
      Buffer.from("Two")
    );
  });

  // Three files alike, so the pack stores two of them as deltas, each built
  // from more than a write may build in memory at once
  it("builds a large file stored as a delta in scratch space, not in memory", async function () {
    const size = materialize.IN_MEMORY_DELTA_BYTES + 2 * 1024 * 1024;
    const base = crypto.randomBytes(size);
    const files = {};

    for (let i = 0; i < 3; i++) {
      const copy = Buffer.from(base);
      copy.write("Edit " + i, i * 1024 * 1024);
      files["copy-" + i + ".bin"] = copy;
    }

    const first = await commit(this, files);
    let reserve = null;

    this.watchScratch = function (scratch) {
      reserve = spyOn(scratch, "reserve").and.callThrough();
    };

    await apply(this, EMPTY_TREE, first);

    expect(reserve.calls.count()).toBeGreaterThanOrEqual(2);
    for (const name of Object.keys(files))
      expect(
        Buffer.compare(await folder.read(this.blog.id, "/" + name), files[name])
      ).toBe(0);
  });

  it(
    "writes a large file byte for byte, without holding it in memory",
    async function () {
      // Random data with NULs and newlines where a parser of cat-file's output
      // could be confused, and far more than a chunk. It ends in a newline too.
      const blob = Buffer.alloc(96 * 1024 * 1024);
      const block = crypto.randomBytes(1024 * 1024);

      block[0] = 0;
      block[1] = 10;
      block[block.length - 1] = 10;

      for (let offset = 0; offset < blob.length; offset += block.length)
        block.copy(blob, offset);

      const first = await commit(this, {
        "big.bin": blob,
        "after.txt": "After the large file",
      });
      const growth = await memoryGrowth(this, EMPTY_TREE, first);

      // Buffering the file would add at least its size
      expect(growth).toBeLessThan(blob.length / 2);
      expect(
        Buffer.compare(await folder.read(this.blog.id, "/big.bin"), blob)
      ).toBe(0);
      expect((await folder.read(this.blog.id, "/after.txt")).toString()).toBe(
        "After the large file"
      );
    },
    120 * 1000
  );

  describe("paths which are not safe", function () {
    it("never writes to or removes the folder's .git directory", async function () {
      await folder.write(
        this.blog.id,
        "/.git/config",
        "The live clone's config"
      );

      const first = await commitExactly(this, {
        ".git": {
          config: "Overwritten",
          hooks: { "post-checkout": "#!/bin/sh\n" },
        },
        ".GIT": { config: "Overwritten" },
        "fine.txt": "Fine",
      });

      expect(await apply(this, EMPTY_TREE, first)).toEqual(["fine.txt"]);

      const second = await commitExactly(this, { "fine.txt": "Fine" });

      expect(await apply(this, first, second)).toEqual([]);
      expect(await listBlog(this)).toEqual({
        ".git/": true,
        ".git/config": Buffer.from("The live clone's config"),
        "fine.txt": Buffer.from("Fine"),
      });
    });

    it("never writes outside the folder", async function () {
      const first = await commitExactly(this, {
        "..": { outside: { "pwned.txt": "Escaped" } },
        nested: {
          "..": { "pwned.txt": "Escaped" },
          ".": { "pwned.txt": "Escaped" },
        },
        "fine.txt": "Fine",
      });

      expect(await apply(this, EMPTY_TREE, first)).toEqual(["fine.txt"]);
      expect(await list(this.tmp + "/outside")).toEqual({});
      expect(await fs.readdir(this.tmp)).not.toContain("pwned.txt");
      expect(await listBlog(this)).toEqual({ "fine.txt": Buffer.from("Fine") });
    });
  });

  it("writes the rest when a file can't be read, and that one when retried", async function () {
    const first = await commit(this, {
      "good.txt": "Good",
      "bad.txt": "Bad",
      "gone.txt": "Gone",
    });
    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, {
      "good.txt": "Better",
      "bad.txt": "Worse",
      "gone.txt": null,
    });
    const failed = [];

    // The removal and the readable change are applied, and only they are
    // passed on to be built
    expect(
      (
        await apply(this, first, second, {
          failing: [await write(this, "Worse")],
          failed,
        })
      ).sort()
    ).toEqual(["gone.txt", "good.txt"]);
    expect(failed).toEqual(["bad.txt"]);
    expect(await listBlog(this)).toEqual({
      "good.txt": Buffer.from("Better"),
      "bad.txt": Buffer.from("Bad"),
    });

    // A later run, with nothing changed between its commits, writes it
    const retried = [];
    expect(
      await apply(this, second, second, {
        retry: ["bad.txt"],
        failed: retried,
      })
    ).toEqual(["bad.txt"]);
    expect(retried).toEqual([]);
    expect(await listBlog(this)).toEqual({
      "good.txt": Buffer.from("Better"),
      "bad.txt": Buffer.from("Worse"),
    });
  });

  it("leaves a large file as it was when its new blob fails part way", async function () {
    const before = crypto.randomBytes(materialize.SKIP_CHECK_BYTES + 1024);
    const after = crypto.randomBytes(materialize.SKIP_CHECK_BYTES + 2048);
    const first = await commit(this, { "big.bin": before });
    await apply(this, EMPTY_TREE, first);

    const second = await commit(this, { "big.bin": after });
    const failed = [];

    expect(
      await apply(this, first, second, {
        breaking: [await write(this, after)],
        failed,
      })
    ).toEqual([]);
    expect(failed).toEqual(["big.bin"]);
    expect(await storage.read(this.blog.id, "/big.bin")).toEqual(before);
  });

  it("removes a path it retries which the commit no longer has", async function () {
    const first = await commit(this, { "a.txt": "A" });
    await apply(this, EMPTY_TREE, first);
    await storage.write(this.blog.id, "/left/behind.txt", "Left behind");

    expect(
      await apply(this, first, first, { retry: ["left/behind.txt"] })
    ).toEqual(["left/behind.txt"]);
    expect(await listBlog(this)).toEqual({ "a.txt": Buffer.from("A") });
  });

  it("never writes a file Blot ignores, and removes one already there", async function () {
    const first = await commit(this, {
      "a.txt": "A",
      ".DS_Store": "Finder",
      "posts/notes.md~": "Backup",
      "~$report.docx": "Lock",
    });

    // Passed on, so an entry an earlier sync built for one goes
    expect((await apply(this, EMPTY_TREE, first)).sort()).toEqual([
      ".DS_Store",
      "a.txt",
      "posts/notes.md~",
      "~$report.docx",
    ]);
    expect(await listBlog(this)).toEqual({ "a.txt": Buffer.from("A") });

    // One an earlier sync wrote, before these were skipped
    await storage.write(this.blog.id, "/.DS_Store", "Finder");

    const second = await commit(this, {
      ".DS_Store": "Finder again",
      "posts/notes.md~": null,
    });

    expect((await apply(this, first, second)).sort()).toEqual([
      ".DS_Store",
      "posts/notes.md~",
    ]);
    expect(await listBlog(this)).toEqual({ "a.txt": Buffer.from("A") });

    // A run of the same range again, after one which removed the file but
    // stopped before its path was queued, still passes the path on
    expect((await apply(this, first, second)).sort()).toEqual([
      ".DS_Store",
      "posts/notes.md~",
    ]);
  });

  it("never writes an ignored path left in the retry set, and removes it", async function () {
    const first = await commit(this, { "a.txt": "A", ".DS_Store": "Finder" });
    await apply(this, EMPTY_TREE, first);
    await storage.write(this.blog.id, "/.DS_Store", "Finder");

    const failed = [];
    expect(
      await apply(this, first, first, { retry: [".DS_Store"], failed })
    ).toEqual([".DS_Store"]);
    expect(failed).toEqual([]);
    expect(await listBlog(this)).toEqual({ "a.txt": Buffer.from("A") });
  });

  async function failure(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
  }

  it("fails if the store does not have a commit", async function () {
    await commit(this, { "a.txt": "A" });

    const err = await failure(
      apply(this, EMPTY_TREE, "0123456789012345678901234567890123456789")
    );

    expect(err).toEqual(jasmine.any(Error));
    expect(err.code).toBe("NOT_FOUND");
  });
});
