describe("template source editor view names", function () {
  global.test.blog();

  const express = require("express");
  const cookieParser = require("cookie-parser");
  const http = require("http");
  const client = require("../../../../models/client");
  const key = require("../../../../models/template/key");
  const Template = require("../../../../models/template");
  const parse = require("../../../util/parse");
  const csrf = require("../../../util/csrf");
  const breadcrumbs = require("../../../util/breadcrumbs");
  const SourceCode = require("../source-code");

  const TOKEN = "test-csrf-token";
  const HASH_NAME = "style#ondisk.css";
  // setView refuses this name now, but views saved before it did still exist
  const SLASH_NAME = ".well-known/webfinger";

  beforeEach(async function () {
    this.template = await Template.create(this.blog.id, "names-test", {});
    await Template.setView(this.template.id, {
      name: HASH_NAME,
      url: "/style-ondisk.css",
      content: "body {}",
    });

    await Template.setView(this.template.id, {
      name: "placeholder.txt",
      url: "/placeholder",
      content: "hello",
    });
    await client.rename(
      key.view(this.template.id, "placeholder.txt"),
      key.view(this.template.id, SLASH_NAME)
    );
    await client.hSet(
      key.view(this.template.id, SLASH_NAME),
      "name",
      SLASH_NAME
    );
    await client.sRem(key.allViews(this.template.id), "placeholder.txt");
    await client.sAdd(key.allViews(this.template.id), SLASH_NAME);

    const app = express();
    app.use(cookieParser());
    app.use(parse);
    app.use(csrf);
    app.use(breadcrumbs);
    app.use("/source-code", (req, res, next) => {
      req.blog = this.blog;
      req.template = this.template;
      res.locals.base = "/sites/test";
      // The dashboard's res.message redirects after setting a flash message
      res.message = (url) => res.redirect(url);
      next();
    });
    app.use("/source-code", SourceCode);
    app.use((err, req, res, next) => {
      res.status(err.status || 500).send(err.message);
    });

    this.server = await new Promise((resolve) => {
      const server = app.listen(0, () => resolve(server));
    });
  });

  afterEach(function () {
    this.server.close();
  });

  function post(server, path, fields = {}) {
    const body = new URLSearchParams({ _csrf: TOKEN, ...fields }).toString();
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          method: "POST",
          port: server.address().port,
          path,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "Content-Length": Buffer.byteLength(body),
            Cookie: `__Host-csrf=${TOKEN}`,
          },
        },
        (response) => {
          let data = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (data += chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              location: response.headers.location,
              text: data,
            })
          );
        }
      );
      request.on("error", reject);
      request.end(body);
    });
  }

  function get(server, path) {
    return new Promise((resolve, reject) => {
      http
        .get({ port: server.address().port, path }, (response) => {
          response.resume();
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              location: response.headers.location,
            })
          );
        })
        .on("error", reject);
    });
  }

  // Runs a loader middleware against a stub request and returns the response
  function load(loader, viewSlug) {
    const req = { template: this.template, blog: this.blog, params: {} };
    if (viewSlug) req.params.viewSlug = viewSlug;
    const res = { locals: {} };
    return new Promise((resolve, reject) => {
      const maybe = loader(req, res, (err) =>
        err ? reject(err) : resolve({ req, res })
      );
      if (maybe && maybe.catch) maybe.catch(reject);
    });
  }

  async function exists(template, name) {
    return (await client.sMembers(key.allViews(template.id))).includes(name);
  }

  it("saves a view named with a hash", async function () {
    const res = await post(
      this.server,
      "/source-code/" + encodeURIComponent(HASH_NAME) + "/edit",
      { content: "body { color: red }", url: "/style-ondisk.css" }
    );

    expect(res.status).toEqual(200);
    expect(
      (await Template.getView(this.template.id, HASH_NAME)).content
    ).toEqual("body { color: red }");
  });

  // The proxy replaces the body of a 500 (proxy/config/reverse-proxy-base.conf)
  it("answers a mistake in a file with a 400", async function () {
    const view = encodeURIComponent(HASH_NAME);

    for (const path of [
      view + "/edit",
      view + "/configure",
      "package.json/edit",
    ]) {
      const res = await post(this.server, "/source-code/" + path, {
        content: "{{#title}}",
      });
      expect(res.status).toEqual(400);
    }
  });

  it("deletes a view named with a hash", async function () {
    const res = await post(
      this.server,
      "/source-code/" + encodeURIComponent(HASH_NAME) + "/delete"
    );

    expect(res.status).toEqual(302);
    expect(await exists(this.template, HASH_NAME)).toEqual(false);
  });

  it("deletes a view named with a slash", async function () {
    expect(await exists(this.template, SLASH_NAME)).toEqual(true);

    const res = await post(
      this.server,
      "/source-code/" + encodeURIComponent(SLASH_NAME) + "/delete"
    );

    expect(res.status).toEqual(302);
    expect(await exists(this.template, SLASH_NAME)).toEqual(false);
  });

  it("refuses to call a view package.json", async function () {
    const create = await post(this.server, "/source-code/create", {
      name: "package.json",
    });
    const rename = await post(
      this.server,
      "/source-code/" + encodeURIComponent(HASH_NAME) + "/rename",
      { name: "package.json" }
    );

    expect(create.status).not.toEqual(302);
    expect(rename.status).not.toEqual(302);
    expect(await exists(this.template, "package.json")).toEqual(false);
    expect(await exists(this.template, HASH_NAME)).toEqual(true);
  });

  it("redirects to the encoded name after creating a view", async function () {
    const res = await post(this.server, "/source-code/create", {
      name: "new#file.css",
    });

    expect(res.status).toEqual(302);
    expect(res.location).toEqual("/sites/test/source-code/new%23file.css/edit");
  });

  it("redirects the index to the encoded name of the first file", async function () {
    const res = await get(this.server, "/source-code");

    expect(res.status).toEqual(302);
    // ".well-known/webfinger" sorts first
    expect(res.location).toEqual(
      "/sites/test/source-code/.well-known%2Fwebfinger/edit"
    );
  });

  it("keeps all of a view's URLs when it is renamed", async function () {
    const urls = ["/list", "/list/page/:page"];
    await Template.setView(this.template.id, {
      name: "list.html",
      url: urls,
      content: "List",
    });

    await post(this.server, "/source-code/list.html/rename", {
      name: "all.html",
    });

    expect(
      (await Template.getView(this.template.id, "all.html")).urlPatterns
    ).toEqual(urls);
  });

  it("redirects to the encoded name after renaming a view", async function () {
    const res = await post(
      this.server,
      "/source-code/" + encodeURIComponent(HASH_NAME) + "/rename",
      { name: "renamed#file.css" }
    );

    expect(res.status).toEqual(302);
    expect(res.location).toEqual(
      "/sites/test/source-code/renamed%23file.css/edit"
    );
  });

  it("gives every listed view an encoded name", async function () {
    const { res } = await load.call(this, require("../load/template-views"));
    const encoded = {};
    res.locals.views.forEach((view) => (encoded[view.name] = view.nameEncoded));

    expect(encoded[HASH_NAME]).toEqual("style%23ondisk.css");
    expect(encoded[SLASH_NAME]).toEqual(".well-known%2Fwebfinger");
    expect(encoded["package.json"]).toEqual("package.json");
  });

  it("gives the loaded view an encoded name", async function () {
    const views = require("../load/template-views");
    const view = require("../load/template-view");

    for (const name of [HASH_NAME, SLASH_NAME]) {
      const req = {
        template: this.template,
        blog: this.blog,
        params: { viewSlug: name },
      };
      const res = { locals: {} };
      await new Promise((resolve, reject) =>
        views(req, res, (err) => (err ? reject(err) : resolve()))
      );
      await new Promise((resolve, reject) =>
        view(req, res, (err) => (err ? reject(err) : resolve()))
      );
      expect(req.view.nameEncoded).toEqual(encodeURIComponent(name));
    }
  });

  it("creates, renames and deletes files in the folder of a local template", async function () {
    const folder = require("../../../../storage/folder");
    await Template.setMetadata(this.template.id, { localEditing: true });
    this.template = await Template.getMetadata(this.template.id);

    const names = async () => {
      for (const root of ["/Templates", "/templates"]) {
        const dir = root + "/" + this.template.slug;
        if (await folder.exists(this.blog.id, dir))
          return (await folder.listNames(this.blog.id, dir)).map((e) => e.name);
      }
      return [];
    };

    await post(this.server, "/source-code/create", { name: "new.html" });
    expect(await names()).toContain("new.html");

    await post(this.server, "/source-code/new.html/rename", {
      name: "moved.html",
    });
    expect(await names()).toContain("moved.html");
    expect(await names()).not.toContain("new.html");

    await post(this.server, "/source-code/moved.html/delete");
    expect(await names()).not.toContain("moved.html");
    expect(await names()).toContain("package.json");
  });
});
