describe("template", function () {
  const folder = require("../../../storage/folder");
  const client = require("../../client");
  const Blog = require("../../blog");

  const {
    buildFromFolder,
    writeToFolder,
    getMetadata,
    setMetadata,
    setView,
    makeID,
  } = require("../index");

  const folderRenames = require("../folderRenames");
  const key = require("../key");

  const getBlog = (by) => Blog.get(by);
  const setBlog = (blogID, updates) => Blog.set(blogID, updates);
  const getAllViews = require("../index").getAllViews;
  const createShareID = require("../index").createShareID;
  const getByShareID = require("../index").getByShareID;

  require("./setup")({ createTemplate: true });

  // Installs a local template with one view, written out to the blog folder
  async function installLocalTemplate(test, install = true) {
    await setView(test.template.id, {
      name: "index.html",
      content: "<h1>Title</h1>",
    });
    await setMetadata(test.template.id, {
      localEditing: true,
      description: "Custom description",
      cloneFrom: "SITE:blog",
    });
    if (install) await setBlog(test.blog.id, { template: test.template.id });
    await writeToFolder(test.blog.id, test.template.id);
  }

  const templatesDir = () => "/Templates";

  // Copies a file or a directory in the blog's folder
  async function copyFolder(blogID, from, to) {
    const stat = await folder.stat(blogID, from);

    if (!stat.isDirectory) {
      return folder.write(blogID, to, await folder.read(blogID, from));
    }

    await folder.mkdir(blogID, to);

    for await (const path of folder.walk(blogID, from)) {
      await folder.write(
        blogID,
        to + path.slice(from.length),
        await folder.read(blogID, path)
      );
    }
  }

  const exists = async (id) => {
    try {
      await getMetadata(id);
      return true;
    } catch (e) {
      return false;
    }
  };

  const expireWindow = async (blogID) => {
    const pending = await folderRenames.readPending(blogID);
    for (const id of Object.keys(pending)) {
      pending[id].since = Date.now() - folderRenames.RENAME_WINDOW - 1000;
      await folderRenames.setPending(blogID, id, pending[id]);
    }
  };

  async function expectRenamed(test, newSlug) {
    const newID = makeID(test.blog.id, newSlug);
    const blog = await getBlog({ id: test.blog.id });
    const metadata = await getMetadata(newID);

    expect(blog.template).toEqual(newID);
    expect(metadata.localEditing).toEqual(true);
    expect(metadata.description).toEqual("Custom description");
    expect(metadata.cloneFrom).toEqual("SITE:blog");
    expect(await exists(test.template.id)).toEqual(false);
  }

  it("migrates the installed template when its folder is renamed", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.move(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      templatesDir(this) + "/renamed"
    );
    await buildFromFolder(this.blog.id);

    await expectRenamed(this, "renamed");
  });

  it("migrates when the new folder appears in a later sync than the removal", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.move(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      "/.moved"
    );
    await buildFromFolder(this.blog.id);

    // Nothing is dropped while we wait to see if it was a rename
    expect(await exists(this.template.id)).toEqual(true);

    await folder.move(this.blog.id, "/.moved", templatesDir(this) + "/renamed");
    await buildFromFolder(this.blog.id);

    await expectRenamed(this, "renamed");
  });

  it("migrates when the removal arrives in a later sync than the new folder", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await copyFolder(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      templatesDir(this) + "/renamed"
    );
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);

    await expectRenamed(this, "renamed");
  });

  it("migrates when the renamed folder's files were also edited", async function () {
    await installLocalTemplate(this);
    await setView(this.template.id, {
      name: "entry.html",
      content: "<p>Entry</p>",
    });
    await writeToFolder(this.blog.id, this.template.id);
    await buildFromFolder(this.blog.id);

    await folder.move(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      templatesDir(this) + "/renamed"
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/renamed/index.html",
      "<h1>Edited</h1>"
    );
    await buildFromFolder(this.blog.id);

    await expectRenamed(this, "renamed");
  });

  it("installs the default template if no rename is found within the window", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);

    // Still installed while we wait
    expect((await getBlog({ id: this.blog.id })).template).toEqual(
      this.template.id
    );

    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });

    expect(blog.template).toBeTruthy();
    expect(blog.template).not.toEqual(this.template.id);
    expect(await exists(blog.template)).toEqual(true);
    expect(await exists(this.template.id)).toEqual(false);
  });

  it("drops the missing template as soon as another template is installed", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);
    expect(await exists(this.template.id)).toEqual(true);

    await setBlog(this.blog.id, { template: "SITE:blog" });
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });

    expect(await exists(this.template.id)).toEqual(false);
    expect(blog.template).not.toEqual(this.template.id);
    expect(
      await client.hGetAll(folderRenames.pendingKey(this.blog.id))
    ).toEqual({});

    // Nothing further happens once the window has passed
    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);
    expect((await getBlog({ id: this.blog.id })).template).toEqual(
      blog.template
    );
  });

  it("installs the default once the window has passed and the pending record is read back from Redis", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);

    const pending = await folderRenames.readPending(this.blog.id);
    expect(Object.keys(pending)).toEqual([this.template.id]);
    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);

    expect(await exists(this.template.id)).toEqual(false);
    expect((await getBlog({ id: this.blog.id })).template).not.toEqual(
      this.template.id
    );
  });

  it("keeps the pending record for longer than the rename window", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);

    const ttl = await client.ttl(folderRenames.pendingKey(this.blog.id));

    expect(ttl * 1000).toBeGreaterThan(folderRenames.RENAME_WINDOW * 2);
  });

  it("does not migrate when several new templates resemble the old one equally", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.move(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      templatesDir(this) + "/copy-a"
    );
    await copyFolder(
      this.blog.id,
      templatesDir(this) + "/copy-a",
      templatesDir(this) + "/copy-b"
    );
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });

    expect(blog.template).toEqual(this.template.id);
    expect(await exists(this.template.id)).toEqual(true);
  });

  it("keeps the share link working after a rename", async function () {
    await installLocalTemplate(this);
    const shareID = await createShareID(this.template.id);
    await buildFromFolder(this.blog.id);

    await folder.move(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      templatesDir(this) + "/renamed"
    );
    await buildFromFolder(this.blog.id);

    const shared = await getByShareID(shareID);

    expect(shared.id).toEqual(makeID(this.blog.id, "renamed"));
    expect(shared.shareID).toEqual(shareID);
  });

  it("installs a fresh default when the installed template is a local edit of the default theme", async function () {
    // Installing the default template forks it to {blogID}:blog, which the test
    // blog already has: make that fork itself the locally edited template
    const id = makeID(this.blog.id, "Blog");
    await setMetadata(id, { localEditing: true });
    const template = await getMetadata(id);
    await setBlog(this.blog.id, { template: id });
    await writeToFolder(this.blog.id, id);
    await buildFromFolder(this.blog.id);

    await folder.remove(this.blog.id, templatesDir(this) + "/" + template.slug);
    await buildFromFolder(this.blog.id);
    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });
    const installed = await getMetadata(blog.template);
    const { views } = await getAllViews(blog.template);

    expect(installed.localEditing).toEqual(false);
    expect(Object.keys(views).length).toBeGreaterThan(0);
  });

  it("does not pair a template created long after the folder went missing", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    const saved = "/.saved";
    await copyFolder(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      saved
    );
    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);
    await expireWindow(this.blog.id);

    await copyFolder(this.blog.id, saved, templatesDir(this) + "/late");
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });

    expect(blog.template).not.toEqual(makeID(this.blog.id, "late"));
    expect(blog.template).not.toEqual(this.template.id);
    expect(await exists(this.template.id)).toEqual(false);
  });

  it("does not adopt a template that only shares view names", async function () {
    await installLocalTemplate(this);
    await setView(this.template.id, {
      name: "entry.html",
      content: "<p>Entry</p>",
    });
    await writeToFolder(this.blog.id, this.template.id);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/other/index.html",
      "<h1>Different</h1>"
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/other/entry.html",
      "<p>Different</p>"
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/other/extra.html",
      "<p>Extra</p>"
    );
    await buildFromFolder(this.blog.id);

    expect((await getBlog({ id: this.blog.id })).template).toEqual(
      this.template.id
    );

    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });

    expect(blog.template).not.toEqual(makeID(this.blog.id, "other"));
    expect(await exists(this.template.id)).toEqual(false);
  });

  it("keeps the template when its folder is renamed only in case", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    const dir = templatesDir(this) + "/" + this.template.slug;
    await folder.move(this.blog.id, dir, dir + "-tmp");
    await folder.move(
      this.blog.id,
      dir + "-tmp",
      templatesDir(this) + "/" + this.template.slug.toUpperCase()
    );
    await buildFromFolder(this.blog.id);
    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);

    expect(await exists(this.template.id)).toEqual(true);
    expect((await getBlog({ id: this.blog.id })).template).toEqual(
      this.template.id
    );
    expect((await getMetadata(this.template.id)).slug).toEqual(
      this.template.slug.toUpperCase()
    );
  });

  it("migrates when the renamed folder's package.json enables itself", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.move(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug,
      templatesDir(this) + "/renamed"
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/renamed/package.json",
      JSON.stringify({ enabled: true })
    );
    await buildFromFolder(this.blog.id);

    await expectRenamed(this, "renamed");
  });

  it("does not accept a rename on matching view names alone", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/other/index.html",
      "<h1>Different</h1>"
    );
    await buildFromFolder(this.blog.id);

    // Still waiting: the unrelated template was not adopted
    expect((await getBlog({ id: this.blog.id })).template).toEqual(
      this.template.id
    );
  });

  it("does not adopt an unrelated new template as the rename", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await folder.write(
      this.blog.id,
      templatesDir(this) + "/other/other.html",
      "<p>Other</p>"
    );
    await buildFromFolder(this.blog.id);
    await expireWindow(this.blog.id);
    await buildFromFolder(this.blog.id);

    const blog = await getBlog({ id: this.blog.id });

    expect(blog.template).not.toEqual(makeID(this.blog.id, "other"));
    expect(await exists(this.template.id)).toEqual(false);
  });

  it("drops a template which isn't installed immediately", async function () {
    await installLocalTemplate(this, false);
    await buildFromFolder(this.blog.id);

    await folder.remove(
      this.blog.id,
      templatesDir(this) + "/" + this.template.slug
    );
    await buildFromFolder(this.blog.id);

    expect(await exists(this.template.id)).toEqual(false);
  });

  it("reads only the templates named in options.only and keeps the others", async function () {
    const blogID = this.blog.id;
    const write = (name, content) =>
      folder.write(
        blogID,
        templatesDir(this) + "/" + name + "/entries.html",
        content
      );

    await write("Alpha", "<p>one</p>");
    await write("beta", "<p>one</p>");
    await buildFromFolder(blogID);

    await write("Alpha", "<p>two</p>");
    await write("beta", "<p>two</p>");
    await buildFromFolder(blogID, { only: new Set(["alpha"]) });

    const getView = require("../index").getView;
    const content = async (name) =>
      (await getView(makeID(blogID, name), "entries.html")).content;

    expect(await content("Alpha")).toEqual("<p>two</p>");
    expect(await content("beta")).toEqual("<p>one</p>");

    await buildFromFolder(blogID);

    expect(await content("beta")).toEqual("<p>two</p>");
  });

  it("still removes a template whose folder is gone when reading only others", async function () {
    const blogID = this.blog.id;

    await folder.write(blogID, templatesDir(this) + "/alpha/entries.html", "a");
    await folder.write(blogID, templatesDir(this) + "/beta/entries.html", "b");
    await buildFromFolder(blogID);

    await folder.remove(blogID, templatesDir(this) + "/beta");
    await buildFromFolder(blogID, { only: new Set(["beta"]) });

    expect(await exists(makeID(blogID, "alpha"))).toEqual(true);
    expect(await exists(makeID(blogID, "beta"))).toEqual(false);
  });

  // Templates made before create() kept slug and id in step can have a slug
  // whose makeID is another id: the folder named after the slug is read back
  // as that other template, and the old one is left without a folder
  it("drops a template whose slug maps to another id, not the one its folder builds", async function () {
    const blogID = this.blog.id;
    const legacyID = blogID + ":legacy copy";
    const folderID = makeID(blogID, "legacy-copy");

    expect(legacyID).not.toEqual(folderID);

    await client.sAdd(key.blogTemplates(blogID), legacyID);
    await setMetadata(legacyID, {
      id: legacyID,
      name: "Legacy copy",
      slug: "legacy-copy",
      owner: blogID,
      locals: {},
      cdn: {},
      description: "",
      thumb: "",
      localEditing: true,
      previewPath: "/",
      shareID: "",
    });
    await folder.write(
      blogID,
      templatesDir(this) + "/legacy-copy/entries.html",
      "<h1>Legacy</h1>"
    );

    await buildFromFolder(blogID);

    expect(await exists(legacyID)).toEqual(false);
    expect(await exists(folderID)).toEqual(true);

    // Dropping by slug deleted the folder's template on every build
    await buildFromFolder(blogID);

    expect(await exists(folderID)).toEqual(true);
    expect(
      Boolean(await client.sIsMember(key.blogTemplates(blogID), legacyID))
    ).toBe(false);
  });

  it("keeps a template whose folder reappears within the window", async function () {
    await installLocalTemplate(this);
    await buildFromFolder(this.blog.id);

    const dir = templatesDir(this) + "/" + this.template.slug;
    await folder.move(this.blog.id, dir, "/.moved");
    await buildFromFolder(this.blog.id);
    await folder.move(this.blog.id, "/.moved", dir);
    await buildFromFolder(this.blog.id);

    expect(await exists(this.template.id)).toEqual(true);
    expect(
      await client.hGetAll(folderRenames.pendingKey(this.blog.id))
    ).toEqual({});
    expect((await getBlog({ id: this.blog.id })).template).toEqual(
      this.template.id
    );
  });
});
