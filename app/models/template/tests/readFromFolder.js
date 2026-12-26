describe("template", function () {
  const folder = require("../../../storage/folder");
  const get = require("../index").getView;

  const create = require("../index").create;
  const readFromFolder = require("../index").readFromFolder;
  const setView = require("../index").setView;
  const getViewByURL = require("../index").getViewByURL;

  require("./setup")({ createTemplate: true });

  beforeEach(async function () {
    const name = this.blog.handle;

    // readFromFolder takes a path in the blog's folder, which is removed
    // along with the blog
    this.dir = "/Templates/" + name;

    // Writes a file into the template's folder in the blog's folder
    this.put = (path, contents) =>
      folder.write(this.blog.id, this.dir + path, contents);

    await create(this.blog.id, name, { localEditing: true });
  });

  it("reads a package.json which starts with a byte order mark", async function () {
    await this.put(
      "/package.json",
      "\uFEFF" + JSON.stringify({ locals: { foo: "bar" } })
    );

    const template = await readFromFolder(this.blog.id, this.dir);
    expect(template.errors).toEqual({});
    expect(template.locals.foo).toEqual("bar");
  });

  it("drops the byte order mark at the start of a view", async function () {
    await this.put("/head.html", "\uFEFF<title>Hi</title>");

    const template = await readFromFolder(this.blog.id, this.dir);
    expect((await get(template.id, "head.html")).content).toEqual(
      "<title>Hi</title>"
    );
  });

  it("explains that package.json has to be an object", async function () {
    for (const contents of ["null", "[]", '"text"']) {
      await this.put("/package.json", contents);

      const template = await readFromFolder(this.blog.id, this.dir);
      expect(template.errors["package.json"]).toContain("must be an object");
    }
  });

  it("reads template properties from package.json", async function () {
    await this.put("/package.json", JSON.stringify({ locals: { foo: "bar" } }));

    const template = await readFromFolder(this.blog.id, this.dir);
    expect(template.locals.foo).toEqual("bar");
  });

  it("marks a template read from a folder without package.json as locally edited", async function () {
    const setMetadata = require("../index").setMetadata;
    const makeID = require("../util/makeID");
    const test = this;

    await this.put("/entries.html", "{{title}}");
    await setMetadata(makeID(test.blog.id, test.blog.handle), {
      localEditing: false,
    });

    const template = await readFromFolder(test.blog.id, test.dir);
    expect(template.localEditing).toEqual(true);
  });

  it("leaves the blog's cache alone when a sync reads an unchanged template", async function () {
    const read = readFromFolder;
    const getMetadata = require("../index").getMetadata;
    const getBlog = (by) => require("../../blog").get(by);
    const setBlog = (blogID, updates) =>
      require("../../blog").set(blogID, updates);
    const makeID = require("../util/makeID");
    const id = makeID(this.blog.id, this.blog.handle);

    await this.put("/entries.html", "{{title}}");
    await read(this.blog.id, this.dir);
    await setBlog(this.blog.id, { template: id });

    const blogCacheID = (await getBlog({ id: this.blog.id })).cacheID;
    const templateCacheID = (await getMetadata(id)).cacheID;

    await read(this.blog.id, this.dir);

    expect((await getBlog({ id: this.blog.id })).cacheID).toEqual(blogCacheID);
    expect((await getMetadata(id)).cacheID).toEqual(templateCacheID);

    await this.put("/entries.html", "{{title}}!");
    await read(this.blog.id, this.dir);

    expect((await getBlog({ id: this.blog.id })).cacheID).not.toEqual(
      blogCacheID
    );
  });

  it("drops a view whose file was renamed by adding to its name", async function () {
    await this.put("/blog.html", "Blog");
    let template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/blog.html")).viewName).toEqual(
      "blog.html"
    );

    await this.put("/blog.html.bak", "Blog");
    await folder.remove(this.blog.id, this.dir + "/blog.html");
    template = await readFromFolder(this.blog.id, this.dir);

    expect((await getViewByURL(template.id, "/blog.html")).viewName).toEqual(
      null
    );
  });

  it("explains what is wrong with an invalid package.json", async function () {
    await this.put("/package.json", '{\n  "name": "Example",\n}');

    const template = await readFromFolder(this.blog.id, this.dir);
    const message = template.errors["package.json"];

    // The message has to describe the file, not our own failure to
    // rewrite the parse error
    expect(message).not.toContain("Cannot read properties");
    expect(message.toLowerCase()).toContain("json");
  });

  it("ignores view files which are too large", async function () {
    // 3mb of random data should exceed the limit of 2.5mb
    await this.put(
      "/style.css",
      require("crypto").randomBytes(3 * 1000 * 1000)
    );

    const template = await readFromFolder(this.blog.id, this.dir);
    const result = await getViewByURL(template.id, "/style.css");
    expect(result.viewName).toEqual(null);
  });

  it("reports a mistake in a partial written in package.json", async function () {
    await this.put("/entries.html", "{{> header}}");
    await this.put(
      "/package.json",
      JSON.stringify({
        views: { "entries.html": { partials: { header: "Hi {{#title}}" } } },
      })
    );

    const template = await readFromFolder(this.blog.id, this.dir);
    expect(template.errors["entries.html"]).toEqual(
      'Partial "header": Unclosed section "title" at position 13 on line 1'
    );
  });

  it("does not read binary files as views", async function () {
    // Not valid UTF-8, and contains a null byte, like a PNG
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3]);

    await this.put("/style.css", "body {color:pink}");
    await this.put("/logo.png", png);

    const template = await readFromFolder(this.blog.id, this.dir);

    expect((await getViewByURL(template.id, "/logo.png")).viewName).toEqual(
      null
    );
    expect((await getViewByURL(template.id, "/style.css")).viewName).toEqual(
      "style.css"
    );
    expect(template.errors).toEqual({});
  });

  it("drops a view saved from a file that turns out to be binary", async function () {
    await this.put("/logo.png", "not yet an image");
    let template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/logo.png")).viewName).toEqual(
      "logo.png"
    );

    await this.put("/logo.png", Buffer.from([0x89, 0x50, 0x00, 0xff]));
    template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/logo.png")).viewName).toEqual(
      null
    );
  });

  it("reads two files which swap which one includes the other", async function () {
    await this.put("/a.html", "A");
    await this.put("/b.html", "B {{> a}}");
    await readFromFolder(this.blog.id, this.dir);

    await this.put("/a.html", "A {{> b}}");
    await this.put("/b.html", "B");
    const template = await readFromFolder(this.blog.id, this.dir);

    expect(template.errors).toEqual({});
    expect((await get(template.id, "a.html")).content).toEqual("A {{> b}}");
  });

  it("reads a view's properties from package.json", async function () {
    await Promise.all([
      this.put("/style.css", "body {color:pink}"),
      this.put(
        "/package.json",
        JSON.stringify({
          locals: { foo: "bar" },
          views: { "style.css": { url: "/test", locals: { baz: "bat" } } },
        })
      ),
    ]);

    const template = await readFromFolder(this.blog.id, this.dir);
    const result = await getViewByURL(template.id, "/test");
    expect(result.viewName).toEqual("style.css");
  });

  // A client can upload a renamed template folder one file at a time, so a
  // view can be built with its default URL before package.json arrives
  it("uses the URL in a package.json which arrives after the view", async function () {
    await this.put("/blog.html", "Archive");
    let template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/blog.html")).viewName).toEqual(
      "blog.html"
    );

    await this.put(
      "/package.json",
      JSON.stringify({ views: { "blog.html": { url: "/blog" } } })
    );
    template = await readFromFolder(this.blog.id, this.dir);

    expect((await getViewByURL(template.id, "/blog")).viewName).toEqual(
      "blog.html"
    );
    expect((await getViewByURL(template.id, "/blog.html")).viewName).toEqual(
      null
    );
  });

  it("drops a view's settings once they are removed from package.json", async function () {
    const setPackage = (settings) =>
      this.put(
        "/package.json",
        JSON.stringify({ views: { "blog.html": settings } })
      );

    await this.put("/blog.html", "Blog");
    await setPackage({
      url: ["/blog", "/blog/page/:page"],
      locals: { foo: "bar" },
      partials: { header: "Hi" },
    });
    let template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/blog")).viewName).toEqual(
      "blog.html"
    );

    await setPackage({});
    template = await readFromFolder(this.blog.id, this.dir);

    const view = await get(template.id, "blog.html");
    expect(view.locals).toEqual({});
    expect(view.partials).toEqual({});
    expect((await getViewByURL(template.id, "/blog")).viewName).toEqual(null);
    expect((await getViewByURL(template.id, "/blog.html")).viewName).toEqual(
      "blog.html"
    );
  });

  it("drops them after a package.json which couldn't be read, too", async function () {
    await this.put("/blog.html", "Blog");
    await this.put(
      "/package.json",
      JSON.stringify({ views: { "blog.html": { url: "/blog" } } })
    );
    await readFromFolder(this.blog.id, this.dir);

    await this.put("/package.json", "{ nope");
    let template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/blog")).viewName).toEqual(
      "blog.html"
    );

    await this.put("/package.json", "{}");
    template = await readFromFolder(this.blog.id, this.dir);
    expect((await getViewByURL(template.id, "/blog")).viewName).toEqual(null);
  });

  it("forgets the template's locals once package.json has none", async function () {
    await this.put("/package.json", JSON.stringify({ locals: { foo: "bar" } }));
    let template = await readFromFolder(this.blog.id, this.dir);
    expect(template.locals.foo).toEqual("bar");

    await this.put("/package.json", JSON.stringify({ name: "Example" }));
    template = await readFromFolder(this.blog.id, this.dir);
    expect(template.locals).toEqual({});
  });

  it("keeps a view's settings while there is no package.json", async function () {
    await this.put("/blog.html", "Blog");
    await this.put(
      "/package.json",
      JSON.stringify({ views: { "blog.html": { url: ["/a", "/b"] } } })
    );
    await readFromFolder(this.blog.id, this.dir);

    await folder.remove(this.blog.id, this.dir + "/package.json");
    await this.put("/blog.html", "Blog, edited");
    const template = await readFromFolder(this.blog.id, this.dir);

    for (const url of ["/a", "/b"])
      expect((await getViewByURL(template.id, url)).viewName).toEqual(
        "blog.html"
      );
  });

  it("assigns a view a URL automatically", async function () {
    await this.put("/style.css", "body {color:pink}");

    const template = await readFromFolder(this.blog.id, this.dir);
    const result = await getViewByURL(template.id, "/style.css");
    expect(result.viewName).toEqual("style.css");
  });

  // By default, when a new view is read from a template folder its URL
  // is set to its name, i.e. tags.html will be accessible at /tags.html
  // on the blog. It's possible to edit this URL/route on the template
  // editor. We want to preserve this URL if the template is ever read
  // from a folder in future.
  it("will not clobber the URL for a view set elsewhere", async function () {
    const templateFolder = this.dir;
    const blogID = this.blog.id;

    await this.put("/style.css", "body {color:pink}");
    let template = await readFromFolder(blogID, templateFolder);

    await setView(template.id, { name: "style.css", url: "/foo" });

    template = await readFromFolder(blogID, templateFolder);
    const result = await getViewByURL(template.id, "/foo");
    expect(result.viewName).toEqual("style.css");
  });

  it("removes a view when you remove its file", async function () {
    const dir = this.dir;
    const blogID = this.blog.id;

    await Promise.all([
      this.put("/hello.html", "Hello, world!"),
      this.put("/test.html", "Hello, test!"),
    ]);

    const template = await readFromFolder(blogID, dir);
    const view = await get(template.id, "test.html");
    expect(view.content).toEqual("Hello, test!");

    await folder.remove(blogID, dir + "/test.html");
    await readFromFolder(blogID, dir);

    let missing;
    try {
      missing = await get(template.id, "test.html");
      fail("should have thrown");
    } catch (err) {
      expect(err.message.includes("No view")).toBe(true);
      expect(missing).toEqual(undefined);
    }
  });

  it("reads a view's content from a folder", async function () {
    await this.put("/style.css", "body {color:pink}");

    const template = await readFromFolder(this.blog.id, this.dir);
    const view = await get(template.id, "style");
    expect(view.content).toEqual("body {color:pink}");
  });

  describe("a view whose file hasn't changed", function () {
    const viewReads = (dir) =>
      folder.read.calls
        .allArgs()
        .filter((args) => args[1] === dir + "/style.css").length;

    it("is not read again", async function () {
      await this.put("/style.css", "body {color:pink}");
      await readFromFolder(this.blog.id, this.dir);

      spyOn(folder, "read").and.callThrough();
      const template = await readFromFolder(this.blog.id, this.dir);

      expect(viewReads(this.dir)).toEqual(0);
      expect((await get(template.id, "style.css")).content).toEqual(
        "body {color:pink}"
      );
    });

    it("is read again once the file changes", async function () {
      await this.put("/style.css", "body {color:pink}");
      await readFromFolder(this.blog.id, this.dir);
      await this.put("/style.css", "body {color:red}");

      spyOn(folder, "read").and.callThrough();
      const template = await readFromFolder(this.blog.id, this.dir);

      expect(viewReads(this.dir)).toEqual(1);
      expect((await get(template.id, "style.css")).content).toEqual(
        "body {color:red}"
      );
    });

    it("is read again after the view was saved elsewhere", async function () {
      await this.put("/style.css", "body {color:pink}");
      const template = await readFromFolder(this.blog.id, this.dir);

      await setView(template.id, { name: "style.css", content: "edited" });
      await readFromFolder(this.blog.id, this.dir);

      expect((await get(template.id, "style.css")).content).toEqual(
        "body {color:pink}"
      );
    });

    it("is read again when its settings in package.json change", async function () {
      const pkg = (colour) =>
        this.put(
          "/package.json",
          JSON.stringify({ views: { "style.css": { locals: { colour } } } })
        );

      await this.put("/style.css", "body {color:{{colour}}}");
      await pkg("pink");
      await readFromFolder(this.blog.id, this.dir);
      await pkg("red");

      const template = await readFromFolder(this.blog.id, this.dir);
      expect((await get(template.id, "style.css")).locals.colour).toEqual(
        "red"
      );
    });
  });

  describe("the CDN manifest", function () {
    const reloaded = ["readFromFolder", "setView", "setMetadata", "package"];
    let originals = {};
    let updateCdnManifest;

    // readFromFolder and the modules it saves with, loaded again with a spy
    // in place of util/updateCdnManifest
    function readFromFolderCounting() {
      const real = require("../util/updateCdnManifest");
      updateCdnManifest = jasmine
        .createSpy("updateCdnManifest")
        .and.callFake((id) => real(id));

      const stubbed = require.resolve("../util/updateCdnManifest");
      originals[stubbed] = require.cache[stubbed];
      require.cache[stubbed] = {
        id: stubbed,
        filename: stubbed,
        loaded: true,
        exports: updateCdnManifest,
      };

      reloaded.forEach(function (name) {
        const path = require.resolve("../" + name);
        originals[path] = require.cache[path];
        delete require.cache[path];
      });

      return require("../readFromFolder");
    }

    afterEach(function () {
      Object.keys(originals).forEach(function (path) {
        if (originals[path]) require.cache[path] = originals[path];
        else delete require.cache[path];
      });
      originals = {};
    });

    it("is updated once for a build which changed several views", async function () {
      await this.put("/style.css", "body {color:pink}");
      await this.put("/entries.html", "{{#cdn}}/style.css{{/cdn}}");
      await this.put("/entry.html", "one");
      await readFromFolder(this.blog.id, this.dir);

      await this.put("/style.css", "body {color:red}");
      await this.put("/entry.html", "two");
      await readFromFolderCounting()(this.blog.id, this.dir);

      expect(updateCdnManifest).toHaveBeenCalledTimes(1);
    });

    it("is updated again by the next build after an update failed", async function () {
      await this.put("/style.css", "body {color:pink}");
      await readFromFolder(this.blog.id, this.dir);
      await this.put("/style.css", "body {color:red}");

      const read = readFromFolderCounting();
      updateCdnManifest.and.callFake(() => Promise.reject(new Error("Redis")));

      try {
        await read(this.blog.id, this.dir);
        fail("should have thrown");
      } catch (err) {
        expect(err.message).toEqual("Redis");
      }

      // Nothing changed since, but the manifest is still out of date
      updateCdnManifest.and.callFake(() => Promise.resolve({}));
      await read(this.blog.id, this.dir);
      expect(updateCdnManifest).toHaveBeenCalledTimes(2);

      await read(this.blog.id, this.dir);
      expect(updateCdnManifest).toHaveBeenCalledTimes(2);
    });

    it("is left alone by a build which changed nothing", async function () {
      await this.put("/style.css", "body {color:pink}");
      await readFromFolder(this.blog.id, this.dir);

      await readFromFolderCounting()(this.blog.id, this.dir);

      expect(updateCdnManifest).not.toHaveBeenCalled();
    });
  });

  // A sync waits on buildFromFolder, which waits on this readFromFolder call,
  // before it releases the blog's folder lock. If an error (e.g. Redis
  // rejecting writes during a host cutover) never rejects the call the blog
  // can't sync again until the process restarts.
  describe("when Redis fails", function () {
    let originals = {};

    function readFromFolderWith(stubs) {
      Object.keys(stubs).forEach(function (name) {
        const path = require.resolve("../" + name);
        originals[path] = require.cache[path];
        require.cache[path] = {
          id: path,
          filename: path,
          loaded: true,
          exports: stubs[name],
        };
      });

      const path = require.resolve("../readFromFolder");
      originals[path] = require.cache[path];
      delete require.cache[path];
      return require("../readFromFolder");
    }

    afterEach(function () {
      Object.keys(originals).forEach(function (path) {
        if (originals[path]) require.cache[path] = originals[path];
        else delete require.cache[path];
      });
      originals = {};
    });

    function redisError() {
      return new Error("NOREPLICAS Not enough good replicas to write.");
    }

    it("passes an error creating a new template to the callback", async function () {
      const dir = this.dir + "/new-template";
      const error = redisError();
      const create = jasmine.createSpy("create").and.callFake(function () {
        return Promise.reject(error);
      });

      await folder.write(
        this.blog.id,
        dir + "/entries.html",
        "{{#entries}}{{/entries}}"
      );

      try {
        await readFromFolderWith({ create: create })(this.blog.id, dir);
        fail("should have thrown");
      } catch (err) {
        expect(create).toHaveBeenCalled();
        expect(err).toBe(error);
      }
    });

    it("passes an error reading the template's metadata to the callback", async function () {
      const error = redisError();
      const create = jasmine.createSpy("create");
      const getMetadata = function () {
        return Promise.reject(error);
      };

      await this.put("/style.css", "body {color:pink}");

      try {
        await readFromFolderWith({ create: create, getMetadata: getMetadata })(
          this.blog.id,
          this.dir
        );
        fail("should have thrown");
      } catch (err) {
        // Only a missing template should be created
        expect(create).not.toHaveBeenCalled();
        expect(err).toBe(error);
      }
    });

    it("passes an error saving the template's metadata to the callback", async function () {
      const error = redisError();
      const setMetadata = function () {
        return Promise.reject(error);
      };

      await this.put("/style.css", "body {color:pink}");

      try {
        await readFromFolderWith({ setMetadata: setMetadata })(
          this.blog.id,
          this.dir
        );
        fail("should have thrown");
      } catch (err) {
        expect(err).toBe(error);
      }
    });
  });

  it("ignores a text file too large to be a view, without an error", async function () {
    // Under the limit on the file, but over setView's on a view
    await this.put("/data.js", "a".repeat(2.2 * 1000 * 1000));
    await this.put("/style.css", "body {color:pink}");

    const template = await readFromFolder(this.blog.id, this.dir);

    expect(template.errors).toEqual({});
    expect((await getViewByURL(template.id, "/data.js")).viewName).toEqual(
      null
    );
    expect((await getViewByURL(template.id, "/style.css")).viewName).toEqual(
      "style.css"
    );
  });
});
