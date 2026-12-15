describe("github setup routes", function () {
  const express = require("express");
  const fetch = require("node-fetch");

  // node-fetch makes a redirect's location absolute: compare its path
  function where(res) {
    const location = new URL(res.headers.get("location"), "http://x");
    return location.pathname + location.search;
  }
  const api = require("clients/github/api");
  const database = require("clients/github/database");
  const dashboard = require("clients/github/routes/dashboard");
  const site = require("clients/github/routes/site");
  const transfer = require("clients/github/setup/transfer");
  const setupState = require("clients/github/setup/state");

  global.test.blog();

  // The callback GitHub sends the browser to, which has no session
  describe("the public callback", function () {
    let server, url;

    beforeEach(function (done) {
      const app = express();
      app.use("/clients/github", site);
      server = app.listen(0, function () {
        url = "http://127.0.0.1:" + server.address().port;
        done();
      });
    });

    afterEach(function (done) {
      server.close(done);
    });

    function get(query, cookie) {
      return fetch(url + "/clients/github/authenticate" + query, {
        redirect: "manual",
        headers: cookie ? { Cookie: cookie } : {},
      });
    }

    it("sends the browser to the site named by the cookie", async function () {
      const res = await get(
        "?code=abc&state=s%26t&installation_id=7&setup_action=install",
        "blogToAuthenticate=my-site"
      );

      expect(res.status).toBe(302);
      expect(where(res)).toBe(
        "/sites/my-site/sync/github/authenticate?code=abc&state=s%26t&installation_id=7&setup_action=install"
      );
      expect(res.headers.get("set-cookie")).toMatch(/blogToAuthenticate=;/);
    });

    it("sends someone with no cookie to their sites", async function () {
      const res = await get("?code=abc");

      expect(res.status).toBe(302);
      expect(where(res)).toBe("/sites");
    });
  });

  describe("the dashboard pages", function () {
    let server, url, session, repoId, rendered;

    const REPOSITORY = {
      id: 0,
      name: "blog",
      full_name: "octocat/blog",
      owner: { login: "octocat" },
      private: false,
      default_branch: "main",
      permissions: { push: true },
    };

    beforeEach(function (done) {
      spyOn(console, "log");
      spyOn(console, "error");
      repoId = 1e6 + Math.floor(Math.random() * 1e9);
      REPOSITORY.id = repoId;
      rendered = [];

      session = {
        github: {
          state: "good-state",
          blogID: this.blog.id,
          started: Date.now(),
        },
        save: (done) => done(),
      };

      spyOn(api, "installationToken").and.returnValue(Promise.resolve("t"));
      spyOn(api, "listUserInstallations").and.returnValue(
        Promise.resolve([{ id: 5, account: { login: "octocat" } }])
      );
      spyOn(api, "listInstallationRepositories").and.returnValue(
        Promise.resolve([REPOSITORY])
      );
      // An empty repository
      spyOn(api, "getBranch").and.callFake(async () => {
        throw Object.assign(new Error("empty"), { code: "GITHUB_NOT_FOUND" });
      });
      spyOn(transfer, "start");

      const blog = { id: this.blog.id, handle: this.blog.handle };
      const app = express();

      app.use(function (req, res, next) {
        req.blog = blog;
        req.session = session;
        res.locals.base = "/base";
        res.locals.dashboardBase = "/dash";
        // Nothing is rendered: which view, and with what, is recorded
        res.render = function (view) {
          rendered.push(view.split("/").pop());
          res.send("rendered");
        };
        next();
      });
      app.use(dashboard);

      server = app.listen(0, function () {
        url = "http://127.0.0.1:" + server.address().port;
        done();
      });
    });

    afterEach(async function () {
      await new Promise((resolve) => server.close(resolve));
      await database.drop(this.blog.id);
    });

    function get(path) {
      return fetch(url + path, { redirect: "manual" });
    }

    function post(path, fields) {
      return fetch(url + path, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    }

    function signedIn() {
      Object.assign(session.github, {
        user_token: "u",
        user_token_expires_at: 0,
        github_user_id: 9,
        github_login: "octocat",
      });
    }

    it("sends a site that isn't connected to the connect page", async function () {
      const res = await get("/");
      expect(res.status).toBe(302);
      expect(where(res)).toBe("/base/connect");
    });

    describe("GET /authenticate", function () {
      beforeEach(function () {
        spyOn(api, "exchangeCode").and.returnValue(
          Promise.resolve({
            access_token: "u",
            expires_at: 0,
            refresh_token: "r",
            refresh_token_expires_at: 0,
          })
        );
        spyOn(api, "getAuthenticatedUser").and.returnValue(
          Promise.resolve({ id: 9, login: "octocat" })
        );
      });

      it("keeps the person's tokens in the session, not the record", async function () {
        const res = await get("/authenticate?code=abc&state=good-state");

        expect(res.status).toBe(302);
        expect(where(res)).toBe("/base/choose");
        expect(api.exchangeCode.calls.mostRecent().args[0]).toBe("abc");
        expect(session.github.user_token).toBe("u");
        expect(session.github.github_login).toBe("octocat");
        expect(await database.get(this.blog.id)).toBe(null);
      });

      it("refuses another state", async function () {
        const res = await get("/authenticate?code=abc&state=other");

        expect(where(res)).toBe("/base/connect");
        expect(api.exchangeCode).not.toHaveBeenCalled();
        expect(session.github.user_token).toBeUndefined();
        expect(session.githubMessage).toBeDefined();
      });

      it("refuses a code that comes back without the state", async function () {
        const res = await get("/authenticate?code=abc&installation_id=5");

        expect(where(res)).toBe("/base/connect");
        expect(api.exchangeCode).not.toHaveBeenCalled();
      });

      it("goes on to the repositories after an install that returns no state or code", async function () {
        session.github.user_token = "ut";
        const res = await get(
          "/authenticate?installation_id=5&setup_action=install"
        );

        expect(where(res)).toBe("/base/choose");
        expect(api.exchangeCode).not.toHaveBeenCalled();
      });

      it("refuses a sign in that wasn't started, or started too long ago", async function () {
        session.github.started = Date.now() - 16 * 60 * 1000;
        const late = await get("/authenticate?code=abc&state=good-state");
        delete session.github;
        const none = await get("/authenticate?code=abc&state=good-state");

        expect(where(late)).toBe("/base/connect");
        expect(where(none)).toBe("/base/connect");
        expect(api.exchangeCode).not.toHaveBeenCalled();
      });

      it("returns to the connect page when the person declines", async function () {
        const res = await get(
          "/authenticate?error=access_denied&state=good-state"
        );

        expect(where(res)).toBe("/base/connect");
        expect(api.exchangeCode).not.toHaveBeenCalled();
      });
    });

    describe("GET /redirect", function () {
      it("keeps a state in the session and sets the cookie", async function () {
        delete session.github;
        const res = await get("/redirect");

        expect(res.status).toBe(302);
        const location = new URL(res.headers.get("location"));
        expect(location.origin + location.pathname).toBe(
          "https://github.com/login/oauth/authorize"
        );
        expect(location.searchParams.get("state")).toBe(session.github.state);
        expect(session.github.state).toMatch(/^[0-9a-f]{32}$/);
        expect(res.headers.get("set-cookie")).toMatch(
          new RegExp("blogToAuthenticate=" + this.blog.handle)
        );
      });
    });

    describe("GET /install", function () {
      it("sets the cookie again and keeps the session's state", async function () {
        const res = await get("/install");

        expect(res.status).toBe(302);
        const location = new URL(res.headers.get("location"));
        expect(location.pathname).toMatch(/\/installations\/new$/);
        expect(location.searchParams.get("state")).toBe("good-state");
        expect(res.headers.get("set-cookie")).toMatch(
          new RegExp("blogToAuthenticate=" + this.blog.handle)
        );
      });
    });

    describe("POST /choose", function () {
      it("refuses a repository the person can't see", async function () {
        signedIn();

        const res = await post("/choose", { repo_id: "123", path: "" });

        expect(res.status).toBe(400);
        expect(await database.get(this.blog.id)).toBe(null);
        expect(session.github).toBeDefined();
      });

      it("refuses a repository the person can only read", async function () {
        signedIn();
        api.listInstallationRepositories.and.returnValue(
          Promise.resolve([
            Object.assign({}, REPOSITORY, { permissions: { push: false } }),
          ])
        );

        const res = await post("/choose", {
          repo_id: String(repoId),
          path: "",
        });

        expect(res.status).toBe(400);
        expect(await database.get(this.blog.id)).toBe(null);
      });

      it("shows the folders again when another site has the folder", async function () {
        signedIn();
        await database.set("other-site", {
          repo_id: repoId,
          path: "docs",
          installation_id: 5,
        });
        await database.claim("other-site", repoId, "docs");

        const res = await post("/choose", {
          repo_id: String(repoId),
          path: "docs",
        });

        expect(res.status).toBe(409);
        expect(rendered).toEqual(["folder"]);
        expect(await database.get(this.blog.id)).toBe(null);
        expect(transfer.start).not.toHaveBeenCalled();

        await database.drop("other-site");
      });

      it("connects the site and starts copying", async function () {
        signedIn();

        const res = await post("/choose", {
          repo_id: String(repoId),
          path: "",
          new_folder: "/my site/",
        });

        expect(res.status).toBe(302);
        expect(where(res)).toBe("/base");

        const record = await database.get(this.blog.id);
        expect(record.repo_id).toBe(repoId);
        expect(record.owner).toBe("octocat");
        expect(record.repo).toBe("blog");
        expect(record.branch).toBe("main");
        expect(record.path).toBe("my site");
        expect(record.installation_id).toBe(5);
        expect(record.user_token).toBe("u");
        expect(record.github_login).toBe("octocat");
        expect(record.preparing).toBeGreaterThan(0);
        expect(session.github).toBeUndefined();
        expect(transfer.start).toHaveBeenCalledWith(this.blog.id, "none");
      });

      it("reconnects a site whose account lost access as the new person", async function () {
        await database.claim(this.blog.id, repoId, "");
        await database.set(this.blog.id, {
          installation_id: 5,
          owner: "octocat",
          repo: "blog",
          repo_id: repoId,
          branch: "main",
          github_user_id: 3,
          github_login: "former",
          error: "ACCESS_LOST",
          error_since: 1234,
        });

        let res = await get("/connect");
        expect(res.status).toBe(200);
        expect(rendered).toEqual(["connect"]);

        signedIn();
        res = await post("/choose", { repo_id: String(repoId), path: "" });
        expect(res.status).toBe(302);

        const record = await database.get(this.blog.id);
        expect(record.error).toBe("");
        expect(record.error_since).toBe(0);
        expect(record.github_user_id).toBe(9);
        expect(record.github_login).toBe("octocat");
        expect(await database.listBlogsByUser(3)).toEqual([]);
        expect(await database.listBlogsByUser(9)).toEqual([this.blog.id]);
      });

      it("asks which files to keep when both sides have some", async function () {
        signedIn();
        await global.test.folder.writeFiles(this.blog.id, { "/a.txt": "a" });
        api.getBranch.and.returnValue(
          Promise.resolve({ name: "main", sha: "tip", tree_sha: "root" })
        );
        spyOn(api, "getTree").and.returnValue(
          Promise.resolve({
            sha: "root",
            truncated: false,
            tree: [{ path: "a.txt", type: "blob", sha: "1" }],
          })
        );

        const res = await post("/choose", {
          repo_id: String(repoId),
          path: "",
        });

        expect(where(res)).toBe("/base/transfer");
        expect(transfer.start).not.toHaveBeenCalled();
        const record = await database.get(this.blog.id);
        expect(record.choosing).toBeGreaterThan(0);
        expect(record.preparing).toBeGreaterThan(0);
        expect(setupState(record).choosing).toBe(true);
      });
    });

    describe("POST /transfer", function () {
      beforeEach(async function () {
        await database.set(this.blog.id, {
          installation_id: 5,
          owner: "octocat",
          repo: "blog",
          repo_id: repoId,
          branch: "main",
          preparing: Date.now(),
          choosing: Date.now(),
        });
      });

      it("starts the chosen direction", async function () {
        const res = await post("/transfer", { direction: "blot" });

        expect(where(res)).toBe("/base");
        expect(transfer.start).toHaveBeenCalledWith(this.blog.id, "blot");
        expect((await database.get(this.blog.id)).choosing).toBe(0);
      });

      it("refuses a direction it doesn't know", async function () {
        const res = await post("/transfer", { direction: "merge" });

        expect(where(res)).toBe("/base/transfer");
        expect(transfer.start).not.toHaveBeenCalled();
      });

      it("does nothing for a site that isn't waiting", async function () {
        await database.set(this.blog.id, { choosing: 0 });

        const res = await post("/transfer", { direction: "github" });

        expect(where(res)).toBe("/base");
        expect(transfer.start).not.toHaveBeenCalled();
      });
    });
  });

  describe("setup state", function () {
    it("tells the stages apart", function () {
      const now = Date.now();
      const base = { repo_id: 1, preparing: 0, choosing: 0, error: "" };

      expect(setupState(null).none).toBe(true);
      expect(setupState(base).complete).toBe(true);
      expect(setupState({ ...base, preparing: now }, now).copying).toBe(true);
      expect(
        setupState({ ...base, preparing: now, choosing: now }, now).choosing
      ).toBe(true);
      expect(setupState({ ...base, error: "SETUP_FAILED" }).failed).toBe(true);
      expect(
        setupState(
          { ...base, preparing: now - setupState.STALE_AFTER_MS - 1 },
          now
        ).failed
      ).toBe(true);
    });
  });
});
