describe("entry codec", function () {
  require("./setup")();

  const codec = require("../codec");
  const get = require("../get");
  const key = require("../key");
  const redis = require("models/client");

  const title = "<h1>Ünïcödé 🙂 title</h1>";
  const rest = "<p>" + "Some words – 日本語. ".repeat(20) + "</p>";
  const more = "<p>" + "After the break. ".repeat(20) + "</p>";

  it("stores body, teaser and teaserBody as positions when they repeat html", function () {
    const entry = {
      id: "/a.txt",
      html: title + rest + more,
      body: rest + more,
      teaser: title + rest,
      teaserBody: rest,
    };

    const json = codec.encode(entry);
    const compact = JSON.parse(json);

    expect(compact.body).toEqual(title.length);
    expect(compact.teaser).toEqual((title + rest).length);
    expect(compact.teaserBody).toEqual(title.length);
    expect(json.length).toBeLessThan(JSON.stringify(entry).length / 2);
    expect(codec.decode(json)).toEqual(entry);
  });

  it("stores a body which is all of html as a position too", function () {
    const entry = {
      id: "/a.txt",
      html: rest,
      body: rest,
      teaser: rest,
      teaserBody: rest,
    };

    expect(JSON.parse(codec.encode(entry))).toEqual({
      id: "/a.txt",
      html: rest,
      body: 0,
      teaser: rest.length,
      teaserBody: 0,
    });
    expect(codec.decode(codec.encode(entry))).toEqual(entry);
  });

  it("writes out fields which don't repeat html, and short ones", function () {
    const entry = {
      id: "/a.txt",
      html: rest,
      body: "<p>Something else entirely, longer than sixteen</p>",
      teaser: "<p>Elsewhere, also long enough</p>",
      teaserBody: "",
      summary: "Hi",
    };

    expect(codec.encode(entry)).toEqual(JSON.stringify(entry));
    expect(codec.decode(codec.encode(entry))).toEqual(entry);
  });

  it("restores fields cut through a surrogate pair exactly", function () {
    // body starts with the second half of 🙂: slices count UTF-16 code units
    const html = "<h1>" + "x".repeat(20) + "🙂" + "y".repeat(40) + "</h1>";
    const cut = html.indexOf("🙂") + 1;
    const entry = {
      id: "/a.txt",
      html: html,
      body: html.slice(cut),
      teaser: html.slice(0, cut),
      teaserBody: html.slice(cut - 20, cut),
    };

    const compact = JSON.parse(codec.encode(entry));

    expect(compact.body).toEqual(cut);
    expect(compact.teaser).toEqual(cut);
    expect(codec.decode(codec.encode(entry))).toEqual(entry);
    expect(codec.decode(codec.encode(entry)).body.charCodeAt(0)).toEqual(
      entry.body.charCodeAt(0)
    );
  });

  it("restores fields which don't keep the entry's html alive", function () {
    // A list that keeps only teasers (projectEntryFields drops html) must
    // not hold every entry's html too, which a V8 slice of html would
    const v8 = require("v8");
    v8.setFlagsFromString("--expose-gc");
    const gc = require("vm").runInNewContext("gc");

    const teaser = "<p>" + "A teaser. ".repeat(10) + "</p>";
    const kept = [];
    let htmlMB = 0;

    gc();
    const before = process.memoryUsage().heapUsed;

    for (let i = 0; i < 10; i++) {
      const html = teaser + ("<p>Long " + i + " </p>").repeat(200000);
      htmlMB += html.length / 1024 / 1024;
      const json = codec.encode({ id: "/" + i, html: html, teaser: teaser });
      kept.push(codec.decode(json).teaser);
    }

    gc();
    const retainedMB = (process.memoryUsage().heapUsed - before) / 1024 / 1024;

    expect(kept.every((value) => value === teaser)).toBe(true);
    // A slice would keep every html (~30MB); the teasers are ~1KB in all
    expect(retainedMB).toBeLessThan(htmlMB / 4);
  });

  it("stores entries compact and reads them back whole", async function () {
    const entry = await this.set(
      "/a.txt",
      "# Hello\n\n" + "Some words. ".repeat(200)
    );
    const raw = JSON.parse(await redis.get(key.entry(this.blog.id, "/a.txt")));

    expect(typeof raw.body).toEqual("number");
    expect(typeof entry.body).toEqual("string");
    expect(entry.body.length).toBeGreaterThan(0);
    expect(entry.html.endsWith(entry.body)).toBe(true);
  });

  it("keeps body when a save changes html but not body", async function () {
    const set = require("../set");
    const entry = await this.set(
      "/a.txt",
      "# Hello\n\n" + "Some words. ".repeat(200)
    );
    const html = "<p>" + "Rewritten without the old body. ".repeat(20) + "</p>";

    await set(this.blog.id, "/a.txt", { html: html });

    const raw = JSON.parse(await redis.get(key.entry(this.blog.id, "/a.txt")));
    const saved = await this.get("/a.txt");

    // No longer the end of html, so it is written out
    expect(typeof raw.body).toEqual("string");
    expect(saved.html).toEqual(html);
    expect(saved.body).toEqual(entry.body);
  });

  it("reads a deleted entry stored compact, while it has a TTL", async function () {
    const set = require("../set");
    const entry = await this.set(
      "/a.txt",
      "# Hello\n\n" + "Some words. ".repeat(200)
    );

    await set(this.blog.id, "/a.txt", { deleted: true });

    const raw = JSON.parse(await redis.get(key.entry(this.blog.id, "/a.txt")));
    const deleted = await this.get("/a.txt");

    expect(typeof raw.body).toEqual("number");
    expect(await redis.ttl(key.entry(this.blog.id, "/a.txt"))).toBeGreaterThan(
      0
    );
    expect(deleted.deleted).toBe(true);
    expect(deleted.body).toEqual(entry.body);
    expect(deleted.teaser).toEqual(entry.teaser);
  });

  it("reads entries stored with every field written out, beside compact ones", async function () {
    const compact = await this.set("/a.txt", "Compact " + "words ".repeat(20));
    const whole = await this.set("/b.txt", "Whole " + "words ".repeat(20));

    // Store /a.txt compact, as Entry.set will, and /b.txt as entries are
    // stored now
    await redis.set(key.entry(this.blog.id, "/a.txt"), codec.encode(compact));
    await redis.set(key.entry(this.blog.id, "/b.txt"), JSON.stringify(whole));

    const entries = await get(this.blog.id, ["/a.txt", "/b.txt"]);

    expect(entries.map((entry) => entry.path)).toEqual(["/a.txt", "/b.txt"]);
    expect(entries[1]).toEqual(whole);
    expect(entries[0]).toEqual(compact);
    expect(typeof JSON.parse(codec.encode(compact)).body).toEqual("number");
  });
});
