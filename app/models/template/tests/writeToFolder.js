const folder = require("../../../storage/folder");
const join = require("path").posix.join;
require("../../../clients");

describe("template", function () {
  const writeToFolder = require("../index").writeToFolder;
  const setView = require("../index").setView;
  const setMetadata = require("../index").setMetadata;
  const packageAPI = require("../index").package;
  const removeEnabledFromAllTemplates =
    require("../index").removeEnabledFromAllTemplates;
  const writeChangeToFolder = require("../../../dashboard/site/template/save/writeChangeToFolder");

  require("./setup")({ createTemplate: true });

  afterEach(async function () {
    await folder.remove(this.blog.id, "/Templates");
    await folder.remove(this.blog.id, "/templates");
    await folder.remove(this.blog.id, "/posts");
    await folder.remove(this.blog.id, "/drafts");
  });

  it("writes a template to a folder", async function () {
    const test = this;
    const view = {
      name: "post.html",
      content: "<h1>Post content</h1>",
    };

    await setView(this.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    const upperPath = "/Templates/" + test.template.slug + "/" + view.name;
    const lowerPath = "/templates/" + test.template.slug + "/" + view.name;
    const targetPath = (await exists(test, upperPath)) ? upperPath : lowerPath;

    expect(await readText(test, targetPath)).toEqual(view.content);

    if (targetPath === upperPath) {
      expect(await exists(test, "/templates")).toEqual(false);
    } else {
      expect(await exists(test, "/Templates")).toEqual(false);
    }
  });

  it("writes template metadata to package.json in a folder", async function () {
    const test = this;
    const metadata = { locals: { foo: "bar" } };

    await setMetadata(this.template.id, metadata);
    await writeToFolder(test.blog.id, test.template.id);

    const targetPath = await getTemplatePath(test, "package.json");

    expect(JSON.parse(await readText(test, targetPath)).locals).toEqual(
      metadata.locals
    );
  });

  it("removeEnabledFromAllTemplates disables all templates with enabled: true", async function () {
    const test = this;
    const templatesRoot = "/Templates";
    const template1Dir = join(templatesRoot, "template-1");
    const template2Dir = join(templatesRoot, "template-2");
    const template3Dir = join(templatesRoot, "template-3");
    const package1 = JSON.stringify(
      { name: "Template 1", enabled: true },
      null,
      2
    );
    const package2 = JSON.stringify(
      { name: "Template 2", enabled: true },
      null,
      2
    );
    const package3 = JSON.stringify(
      { name: "Template 3", enabled: false },
      null,
      2
    );

    await folder.write(
      test.blog.id,
      join(template1Dir, "package.json"),
      package1
    );
    await folder.write(
      test.blog.id,
      join(template2Dir, "package.json"),
      package2
    );
    await folder.write(
      test.blog.id,
      join(template3Dir, "package.json"),
      package3
    );

    const modifiedSlugs = await removeEnabledFromAllTemplates(test.blog.id);

    // Templates with enabled: true should be disabled
    expect(
      JSON.parse(await readText(test, join(template1Dir, "package.json")))
        .enabled
    ).toEqual(false);
    expect(
      JSON.parse(await readText(test, join(template2Dir, "package.json")))
        .enabled
    ).toEqual(false);

    // Templates with enabled: false should remain unchanged
    expect(
      JSON.parse(await readText(test, join(template3Dir, "package.json")))
        .enabled
    ).toEqual(false);

    // Should return the slugs of modified templates
    expect(Array.isArray(modifiedSlugs)).toBe(true);
    expect(modifiedSlugs.length).toBe(2);
    expect(modifiedSlugs).toContain("template-1");
    expect(modifiedSlugs).toContain("template-2");
  });

  it("regenerates package.json in the local folder when local editing is enabled via package save", async function () {
    const test = this;
    const packageMetadata = { localEditing: true, name: "Local Package" };
    const staleTemplate = Object.assign({}, this.template, {
      localEditing: false,
    });

    await packageAPI.save(this.template.id, packageMetadata);
    await writeChangeToFolder(test.blog, staleTemplate, {
      name: "package.json",
    });

    const packagePath = await getTemplatePath(test, "package.json");
    expect(JSON.parse(await readText(test, packagePath)).name).toEqual(
      packageMetadata.name
    );
  });

  it("writes view metadata to package.json to a folder", async function () {
    const test = this;
    const view = {
      name: "about.html",
      content: "<h1>About page</h1>",
      locals: { foo: "bar" },
    };

    await setView(this.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    const targetPath = await getTemplatePath(test, "package.json");

    expect(
      JSON.parse(await readText(test, targetPath)).views[view.name].locals
    ).toEqual(view.locals);
  });

  it("reuses an existing lowercase templates directory", async function () {
    const test = this;
    const view = {
      name: "welcome.html",
      content: "<h1>Welcome</h1>",
    };
    const lowercaseBase = "/templates";
    const expectedPath =
      lowercaseBase + "/" + test.template.slug + "/" + view.name;

    await folder.mkdir(test.blog.id, lowercaseBase);

    await setView(this.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    expect(await readText(test, expectedPath)).toEqual(view.content);
    expect(await exists(test, "/Templates")).toEqual(false);
  });

  it("creates lowercase templates when root entries are lowercase", async function () {
    const test = this;
    const view = {
      name: "lowercase.html",
      content: "<h1>Lowercase template</h1>",
    };
    const lowercasePath = "/templates/" + test.template.slug + "/" + view.name;

    await folder.mkdir(test.blog.id, "/posts");
    await folder.mkdir(test.blog.id, "/drafts");

    await setView(this.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    expect(await readText(test, lowercasePath)).toEqual(view.content);
    expect(await exists(test, "/Templates")).toEqual(false);
  });

  it("skips rewriting files when contents have not changed", async function () {
    const test = this;
    const view = {
      name: "static.html",
      content: "<h1>Static content</h1>",
    };

    await setView(this.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    const targetPath = await getTemplatePath(test, view.name);
    const originalStat = await folder.stat(test.blog.id, targetPath);

    await writeToFolder(test.blog.id, test.template.id);

    const updatedStat = await folder.stat(test.blog.id, targetPath);
    expect(updatedStat.modified).toEqual(originalStat.modified);
  });

  it("hands a client that writes many files at once the whole template as one change", async function () {
    const blogFolder = require("../../../clients/folder");
    const fs = require("fs-extra");
    const test = this;
    const calls = [];

    await setView(this.template.id, { name: "a.html", content: "<p>A</p>" });
    await setView(this.template.id, { name: "b.html", content: "<p>B</p>" });

    spyOn(blogFolder, "writesAtOnce").and.returnValue(true);
    spyOn(blogFolder, "write").and.callThrough();
    spyOn(blogFolder, "writeMany").and.callFake(
      async function (blog, files, options) {
        calls.push({ paths: files.map((file) => file.path), options: options });
        for (const file of files)
          await folder.write(
            test.blog.id,
            file.path,
            await fs.readFile(file.sourcePath)
          );
      }
    );

    await writeToFolder(test.blog.id, test.template.id);

    expect(calls.length).toEqual(1);
    expect(blogFolder.write).not.toHaveBeenCalled();
    expect(calls[0].paths.map((path) => path.split("/").pop()).sort()).toEqual(
      jasmine.arrayContaining(["a.html", "b.html", "package.json"])
    );
    expect(calls[0].options.message).toContain(test.template.slug);
    expect(await readText(test, await getTemplatePath(test, "b.html"))).toEqual(
      "<p>B</p>"
    );
  });

  it("leaves files which aren't views in the template directory", async function () {
    const test = this;
    const view = {
      name: "clean.html",
      content: "<h1>Clean template</h1>",
    };

    await setView(this.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    const templateDir = await getTemplateDir(test);
    const imagePath = join(templateDir, "logo.png");
    await folder.write(test.blog.id, imagePath, "image");

    await writeToFolder(test.blog.id, test.template.id);

    expect(await readText(test, imagePath)).toEqual("image");
    expect(await readText(test, join(templateDir, view.name))).toEqual(
      view.content
    );
  });

  it("empties the file of a view which is now empty", async function () {
    const test = this;

    await setView(this.template.id, { name: "a.html", content: "A" });
    await writeToFolder(test.blog.id, test.template.id);
    await setView(this.template.id, { name: "a.html", content: "" });
    await writeToFolder(test.blog.id, test.template.id);

    expect(await readText(test, await getTemplatePath(test, "a.html"))).toEqual(
      ""
    );
  });

  it("leaves a file with a backslash in its name, which can't be a view", async function () {
    const test = this;

    await writeToFolder(test.blog.id, test.template.id);

    const filePath = join(await getTemplateDir(test), "notes\\backup.txt");
    await folder.write(test.blog.id, filePath, "keep");

    await writeToFolder(test.blog.id, test.template.id);

    expect(await exists(test, filePath)).toEqual(true);
  });

  it("removes the files it is told to with the local client", async function () {
    const test = this;
    const view = {
      name: "local.html",
      content: "<h1>Local template</h1>",
    };

    await this.blog.update({ client: "local" });
    await setView(test.template.id, view);
    await writeToFolder(test.blog.id, test.template.id);

    const templateDir = await getTemplateDir(test);
    const viewPath = join(templateDir, view.name);
    const originalStat = await folder.stat(test.blog.id, viewPath);
    const orphanPath = join(templateDir, "orphan.html");

    await folder.write(test.blog.id, orphanPath, "orphan");

    // A file whose view still exists is never removed
    await writeToFolder(test.blog.id, test.template.id, {
      remove: ["orphan.html", view.name],
    });

    const rewrittenStat = await folder.stat(test.blog.id, viewPath);

    expect(await exists(test, orphanPath)).toEqual(false);
    expect(rewrittenStat.modified).toEqual(originalStat.modified);
    expect(await readText(test, viewPath)).toEqual(view.content);
  });

  it("keeps what it doesn't store in the folder's package.json", async function () {
    const test = this;

    await setMetadata(this.template.id, { locals: { foo: "old" } });
    await writeToFolder(test.blog.id, test.template.id);
    const path = await getTemplatePath(test, "package.json");
    await folder.write(
      test.blog.id,
      path,
      JSON.stringify({
        name: "Test",
        version: "1.2.0",
        enabled: true,
        locals: { foo: "old" },
        scripts: { build: "make" },
      })
    );

    await setMetadata(this.template.id, { locals: { foo: "new" } });
    await writeToFolder(test.blog.id, test.template.id);

    const saved = JSON.parse(await readText(test, path));
    expect(saved.version).toEqual("1.2.0");
    expect(saved.enabled).toEqual(true);
    expect(saved.scripts).toEqual({ build: "make" });
    expect(saved.locals).toEqual({ foo: "new" });
  });

  it("leaves a package.json it can't read alone, unless that is being saved", async function () {
    const test = this;
    const broken = '{ "locals": { "foo": "bar", } }';

    await writeToFolder(test.blog.id, test.template.id);
    const path = await getTemplatePath(test, "package.json");
    await folder.write(test.blog.id, path, broken);

    await setView(this.template.id, { name: "a.html", content: "A" });
    await writeToFolder(test.blog.id, test.template.id);
    expect(await readText(test, path)).toEqual(broken);

    await writeToFolder(test.blog.id, test.template.id, {
      replacePackage: true,
    });
    expect(JSON.parse(await readText(test, path)).name).toBeDefined();
  });

  it("waits for the folder lock to be released before writing", async function () {
    const folderLock = require("../../../sync/lock");

    await setView(this.template.id, {
      name: "post.html",
      content: "<h1>Locked</h1>",
    });

    const held = await folderLock.lock(this.blog.id, { ttl: 10000 });
    let released = false;

    setTimeout(function () {
      released = true;
      held.release();
    }, 1200);

    await writeToFolder(this.blog.id, this.template.id);

    // The write only ran once the lock was free, and gave the lock back
    expect(released).toEqual(true);
    expect(
      await readText(this, await getTemplatePath(this, "post.html"))
    ).toEqual("<h1>Locked</h1>");
    expect((await folderLock.inspect(this.blog.id)).held).toBeFalsy();
  });

  it("releases the lock if the client left while the request waited for it", async function () {
    const folderLock = require("../../../sync/lock");
    const { holdForRequest } = require("../withFolderLock");
    const EventEmitter = require("events");
    const blogID = this.blog.id;
    const res = new EventEmitter();
    let nextCalled = false;

    const held = await folderLock.lock(blogID, { ttl: 10000 });

    holdForRequest({ blog: { id: blogID } }, res, function () {
      nextCalled = true;
    });

    // Client cancels while waiting, then the lock frees up
    res.emit("close");
    await held.release();
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(nextCalled).toEqual(false);
    expect((await folderLock.inspect(blogID)).held).toBeFalsy();
  });

  it("does not lock again inside a request that already holds the lock", async function () {
    const folderLock = require("../../../sync/lock");
    const { holdForRequest } = require("../withFolderLock");
    const EventEmitter = require("events");
    const blogID = this.blog.id;
    const templateID = this.template.id;
    const res = new EventEmitter();

    await setView(this.template.id, {
      name: "post.html",
      content: "<h1>Held</h1>",
    });

    // Written inside the hold, the lock is already ours so this must not
    // wait for it (which would never be released) or release it early
    await new Promise(function (resolve, reject) {
      holdForRequest({ blog: { id: blogID } }, res, function (err) {
        if (err) return reject(err);

        writeToFolder(blogID, templateID)
          .then(function () {
            return folderLock.inspect(blogID);
          })
          .then(function (state) {
            expect(state.held).toEqual(true);
            res.emit("finish");
            resolve();
          })
          .catch(reject);
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      await readText(this, await getTemplatePath(this, "post.html"))
    ).toEqual("<h1>Held</h1>");
    expect((await folderLock.inspect(blogID)).held).toBeFalsy();
  });
});

// Blog paths, in the blog's folder: the templates directory is "Templates"
// unless the folder already has a lowercase "templates"
async function getTemplateDir(test) {
  const upperPath = "/Templates/" + test.template.slug;
  const lowerPath = "/templates/" + test.template.slug;

  return (await exists(test, upperPath)) ? upperPath : lowerPath;
}

async function getTemplatePath(test, fileName) {
  const templateDir = await getTemplateDir(test);
  return join(templateDir, fileName);
}

function exists(test, path) {
  return folder.exists(test.blog.id, path);
}

async function readText(test, path) {
  return (await folder.read(test.blog.id, path)).toString();
}
