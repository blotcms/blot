describe("template", function () {
  require("./setup")({ createTemplate: true });

  const drop = require("../index").drop;
  const setMetadata = require("../index").setMetadata;
  const getTemplateList = require("../index").getTemplateList;
  const client = require("../../client");
  const Blog = require("../../blog");
  const key = require("../key");
  const generateCdnUrl = require("../util/generateCdnUrl");

  const blogGet = (by) => Blog.get(by);
  const blogSet = (blogID, updates) => Blog.set(blogID, updates);

  it("drops a template", async function () {
    await drop(this.blog.id, this.template.name);
  });

  it("drops a template by its id", async function () {
    await drop.byID(this.blog.id, this.template.id);
    expect(await client.exists(key.metadata(this.template.id))).toEqual(0);
  });

  it("refuses to drop a template by id that the owner doesn't own", async function () {
    const siteID = "SITE:blog";
    const before = await client.exists(key.metadata(siteID));
    let error;

    try {
      await drop.byID(this.blog.id, siteID);
    } catch (err) {
      error = err;
    }

    expect(error).toEqual(jasmine.any(Error));
    expect(await client.exists(key.metadata(siteID))).toEqual(before);
  });

  it("drop removes a template from the list of templates", async function () {
    const test = this;
    const templates = await getTemplateList(test.blog.id);
    expect(templates).toContain(test.template);
    await drop(test.blog.id, test.template.name);
    const remaining = await getTemplateList(test.blog.id);
    expect(remaining).not.toContain(test.template);
  });

  it("drop removes the URL key for a view in the template", async function () {
    const test = this;
    const view = {
      name: "notes.txt",
      content: "Notes content",
      url: "/notes",
    };

    await require("../index").setView(test.template.id, view);
    await drop(test.blog.id, test.template.name);
    const result = await client.keys("*" + test.template.id + "*");
    expect(result).toEqual([]);
  });

  it("drop removes all keys for the template", async function () {
    const test = this;
    await drop(test.blog.id, test.template.name);
    const result = await client.keys("*" + test.template.id + "*");
    expect(result).toEqual([]);
  });

  it("updates the cache ID of the blog which has the template installed after dropping", async function () {
    const test = this;
    await blogSet(test.blog.id, { template: test.template.id });
    const installed = await blogGet({ id: test.blog.id });
    await drop(test.blog.id, test.template.name);
    const blog = await blogGet({ id: test.template.owner });
    expect(blog.cacheID).not.toEqual(installed.cacheID);
  });

  it("leaves the owner blog's cache ID alone when dropping a template it doesn't use", async function () {
    const test = this;
    const before = await blogGet({ id: test.blog.id });
    await drop(test.blog.id, test.template.name);
    const blog = await blogGet({ id: test.blog.id });
    expect(blog.cacheID).toEqual(before.cacheID);
  });

  it("cleans up references when metadata is missing", async function () {
    const test = this;

    await client.del(key.metadata(test.template.id));
    await drop(test.blog.id, test.template.name);
    const isMember = await client.sIsMember(
      key.blogTemplates(test.blog.id),
      test.template.id
    );
    expect(!!isMember).toBe(false);
  });

  it("drop resolves without an error when the template does not exist", async function () {
    const test = this;
    const message = await drop(test.blog.id, "nonexistent-template");
    expect(typeof message).toBe("string");
  });

  it("removes rendered output Redis keys from CDN manifest entries", async function () {
    const test = this;
    const manifest = {
      "assets/style.css": "a1b2c3d4e5f6a7b8",
      "partials/header.html": "b1c2d3e4f5a6b7c8",
    };

    await Promise.all(
      Object.keys(manifest).map(function (target) {
        const hash = manifest[target];
        const renderedKey = key.renderedOutput(hash);
        return client.set(renderedKey, "rendered");
      })
    );
    await setMetadata(test.template.id, { cdn: manifest });
    await drop(test.blog.id, test.template.name);
    await Promise.all(
      Object.keys(manifest).map(async function (target) {
        const hash = manifest[target];
        const renderedKey = key.renderedOutput(hash);
        const result = await client.get(renderedKey);
        expect(result).toBeNull();
      })
    );
  });

  it("queues purges of the CDN URLs in its manifest when dropping a template", async function () {
    const test = this;
    const manifest = {
      "assets/style.css": "d1e2f3a4b5c6d7e8",
      "partials/footer.html": "e1f2a3b4c5d6e7f8",
    };
    const metadataKey = key.metadata(test.template.id);
    const purgeSpy = spyOn(
      require("../../../cdn/purgeQueue"),
      "add"
    ).and.returnValue(Promise.resolve(true));

    await client.hSet(metadataKey, "cdn", JSON.stringify(manifest));
    const rawCdn = await client.hGet(metadataKey, "cdn");
    expect(JSON.parse(rawCdn)).toEqual(manifest);

    await drop(test.blog.id, test.template.name);

    const expectedUrls = Object.keys(manifest).map(function (target) {
      return generateCdnUrl(target, manifest[target]);
    });
    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(purgeSpy).toHaveBeenCalledWith(expectedUrls);
  });

  it("still drops when metadata.cdn is missing or malformed", async function () {
    const test = this;
    const metadataKey = key.metadata(test.template.id);

    await client.hDel(metadataKey, "cdn");
    await drop(test.blog.id, test.template.name);
    await require("../index").create(test.blog.id, "malformed-cdn", {});

    const malformedTemplateID = test.blog.id + ":malformed-cdn";
    await client.hSet(key.metadata(malformedTemplateID), "cdn", '"broken"');
    const message = await drop(test.blog.id, "malformed-cdn");
    expect(typeof message).toBe("string");
  });
});
