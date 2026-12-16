describe("export job", function () {
  global.test.blog();

  const yauzl = require("yauzl");
  const s3 = require("../../storage/s3");
  const email = require("../../helper/email");
  const job = require("../job");

  async function names(body) {
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);

    return new Promise((resolve, reject) => {
      yauzl.fromBuffer(
        Buffer.concat(chunks),
        { lazyEntries: true },
        (err, zipfile) => {
          if (err) return reject(err);
          const found = [];
          zipfile.on("entry", (entry) => {
            found.push(entry.fileName);
            zipfile.readEntry();
          });
          zipfile.on("end", () => resolve(found));
          zipfile.on("error", reject);
          zipfile.readEntry();
        }
      );
    });
  }

  afterEach(async function () {
    await job.removeAll(this.blog.id);
    for (const record of await job.list(this.blog.id))
      await job.alarm.cancel(this.blog.id + ":" + record.id);
  });

  it("queues one export at a time", async function () {
    const first = await job.start(this.blog.id, { uid: this.user.uid });
    const second = await job.start(this.blog.id, {
      uid: this.user.uid,
      notify: true,
    });

    expect(first.state).toBe("queued");
    expect(second.id).toBe(first.id);
    expect(second.notify).toBe(true);
    expect((await job.list(this.blog.id)).map((r) => r.id)).toEqual([first.id]);
  });

  it("builds the export into the bucket, and emails when asked", async function () {
    spyOn(email, "EXPORT_READY").and.returnValue(Promise.resolve());

    await this.blog.write({ path: "/a.txt", content: "a" });

    const queued = await job.start(this.blog.id, {
      uid: this.user.uid,
      notify: true,
    });

    await job.run(this.blog.id + ":" + queued.id);

    const record = await job.get(this.blog.id, queued.id);
    expect(record.state).toBe("done");
    expect(record.size).toBeGreaterThan(0);

    const opened = await job.open(this.blog.id, queued.id);
    const files = await names(opened.body);
    expect(files).toContain("blot-export.json");
    expect(files).toContain("folder/a.txt");

    expect(email.EXPORT_READY).toHaveBeenCalledWith(
      this.user.uid,
      jasmine.objectContaining({ title: this.blog.title })
    );
  });

  it("doesn't email unless asked", async function () {
    spyOn(email, "EXPORT_READY").and.returnValue(Promise.resolve());

    const queued = await job.start(this.blog.id, { uid: this.user.uid });
    await job.run(this.blog.id + ":" + queued.id);

    expect((await job.get(this.blog.id, queued.id)).state).toBe("done");
    expect(email.EXPORT_READY).not.toHaveBeenCalled();
  });

  it("leaves a finished export alone when its alarm fires again", async function () {
    const queued = await job.start(this.blog.id, {});
    await job.run(this.blog.id + ":" + queued.id);
    const done = await job.get(this.blog.id, queued.id);

    await job.run(this.blog.id + ":" + queued.id);

    expect(await job.get(this.blog.id, queued.id)).toEqual(done);
  });

  it("retries a failed build, and gives up after the last attempt", async function () {
    const queued = await job.start(this.blog.id, {});
    const id = this.blog.id + ":" + queued.id;

    spyOn(s3, "uploadStream").and.callFake(async (key, stream) => {
      stream.resume();
      throw new Error("bucket down");
    });

    for (let i = 1; i < job.MAX_ATTEMPTS; i++) {
      await expectAsync(job.run(id)).toBeRejected();
      expect((await job.get(this.blog.id, queued.id)).state).toBe("running");
    }

    await job.run(id);

    const record = await job.get(this.blog.id, queued.id);
    expect(record.state).toBe("failed");
    expect(await job.open(this.blog.id, queued.id)).toBe(null);
  });

  it("finds nothing to open for an unknown or malformed id", async function () {
    expect(await job.open(this.blog.id, "0".repeat(32))).toBe(null);
    expect(await job.open(this.blog.id, "../x")).toBe(null);
  });

  it("sweeps exports once they are a week old", async function () {
    const queued = await job.start(this.blog.id, {});
    await job.run(this.blog.id + ":" + queued.id);

    const key = job.objectKey(this.blog.id, queued.id);

    await job.sweep();
    expect(await s3.head(key)).not.toBe(null);

    await job.sweep({ now: Date.now() + job.KEEP_MS + 60 * 1000 });
    expect(await s3.head(key)).toBe(null);
  });
});
