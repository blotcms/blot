describe("dropbox authenticate state", function () {
  const express = require("express");
  const config = require("../../../config");
  const Database = require("../database");

  const dashboardPath = require.resolve("../routes/dashboard");
  const setupPath = require.resolve("../routes/setup");
  const setClientPath = require.resolve("../../util/setClient");

  const blog = { id: "blog_state_spec", handle: "statespec" };

  let server, url, session, rendered, setup, setClient, originals;

  // Puts a stub in place of a module the dashboard requires
  function stub(path, exports) {
    require.cache[path] = {
      id: path,
      filename: path,
      loaded: true,
      exports,
    };
  }

  beforeEach(function (done) {
    spyOn(console, "log");

    originals = {};
    for (const path of [dashboardPath, setupPath, setClientPath]) {
      originals[path] = require.cache[path];
    }

    setup = jasmine
      .createSpy("setup")
      .and.callFake(() => new Promise(() => {}));
    setClient = jasmine
      .createSpy("setClient")
      .and.callFake(() => Promise.resolve());
    stub(setupPath, setup);
    stub(setClientPath, setClient);

    delete require.cache[dashboardPath];
    const dashboard = require("../routes/dashboard");

    spyOn(Database, "get").and.returnValue(Promise.resolve(null));
    spyOn(Database, "set").and.returnValue(Promise.resolve());

    rendered = [];
    session = { save: (callback) => callback() };

    const app = express();
    app.use(function (req, res, next) {
      req.blog = Object.assign({}, blog);
      req.session = session;
      res.locals.dashboardBase = "/dash";
      // Nothing is rendered: which view is recorded
      res.render = function (view) {
        rendered.push(view.split("/").pop());
        res.send("rendered");
      };
      next();
    });
    app.use("/dropbox", dashboard);

    server = app.listen(0, function () {
      url = "http://127.0.0.1:" + server.address().port;
      done();
    });
  });

  afterEach(function (done) {
    for (const path in originals) {
      if (originals[path]) require.cache[path] = originals[path];
      else delete require.cache[path];
    }
    server.close(done);
  });

  function get(path) {
    return fetch(url + path, { redirect: "manual" });
  }

  function pending(state, blogID) {
    session.dropboxState = {
      state,
      blogID: blogID || blog.id,
      fullAccess: false,
    };
  }

  const STATE = "a".repeat(48);

  it("sends the person to Dropbox with a state stored for the site", async function () {
    const key = config.dropbox.app.key;
    config.dropbox.app.key = config.dropbox.app.key || "test-key";

    let res;
    try {
      res = await get("/dropbox/redirect");
    } finally {
      config.dropbox.app.key = key;
    }

    expect(res.status).toBe(302);
    expect(session.dropboxState.blogID).toBe(blog.id);
    expect(session.dropboxState.state).toMatch(/^[0-9a-f]{48}$/);

    const location = new URL(res.headers.get("location"));
    expect(location.searchParams.get("state")).toBe(session.dropboxState.state);
  });

  it("refuses a code that comes back with no state", async function () {
    pending(STATE);

    const res = await get("/dropbox/authenticate?code=abc");

    expect(res.status).toBe(200);
    expect(rendered).toEqual(["authenticate"]);
    expect(setup).not.toHaveBeenCalled();
    expect(setClient).not.toHaveBeenCalled();
    expect(session.dropbox).toBeUndefined();
  });

  it("refuses a code that comes back with the wrong state", async function () {
    pending(STATE);
    let res = await get(
      "/dropbox/authenticate?code=abc&state=" + "b".repeat(48)
    );
    expect(res.status).toBe(200);

    pending(STATE);
    res = await get("/dropbox/authenticate?code=abc&state=short");
    expect(res.status).toBe(200);

    expect(rendered).toEqual(["authenticate", "authenticate"]);
    expect(setup).not.toHaveBeenCalled();
    expect(setClient).not.toHaveBeenCalled();
  });

  it("refuses a code when no sign in was started", async function () {
    const res = await get("/dropbox/authenticate?code=abc&state=" + STATE);

    expect(res.status).toBe(200);
    expect(setup).not.toHaveBeenCalled();
    expect(setClient).not.toHaveBeenCalled();
  });

  it("refuses a state stored for another site", async function () {
    pending(STATE, "another_blog");

    const res = await get("/dropbox/authenticate?code=abc&state=" + STATE);

    expect(res.status).toBe(200);
    expect(setup).not.toHaveBeenCalled();
    expect(setClient).not.toHaveBeenCalled();
  });

  it("puts back the account's error when it refuses a code", async function () {
    pending(STATE);
    session.dropboxPriorError = {
      error_code: 409,
      error_source: "setup",
      error_since: 1,
    };
    Database.get.and.returnValue(Promise.resolve({ error_code: 0 }));

    await get("/dropbox/authenticate?code=abc&state=wrong");

    expect(Database.set).toHaveBeenCalledWith(blog.id, {
      error_code: 409,
      error_source: "setup",
      error_since: 1,
    });
    expect(setup).not.toHaveBeenCalled();
  });

  it("sets up the account with the right state, once", async function () {
    pending(STATE);

    let res = await get("/dropbox/authenticate?code=abc&state=" + STATE);

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location"), url).pathname).toBe("/dropbox");
    expect(setClient).toHaveBeenCalledTimes(1);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(setup.calls.argsFor(0)[0].code).toBe("abc");
    expect(session.dropboxState).toBeUndefined();

    res = await get("/dropbox/authenticate?code=abc&state=" + STATE);

    expect(res.status).toBe(200);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(setClient).toHaveBeenCalledTimes(1);
  });
});
