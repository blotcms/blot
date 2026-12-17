// Express 5's router keeps no record of the path a middleware or sub-router
// was mounted at: a layer holds only a compiled matcher. The route-access
// spec (app/dashboard/tests/route-access.js) walks the routers' stacks to
// find every route, so this notes each layer's path (and, for a mounted
// Express app, the app) as it is added. It has to run before the app's
// routers are built, so the test runner requires it first
// (scripts/tests/index.js). It only adds properties the router never reads.

const express = require("express");
const Router = express.Router;

const PATH = Symbol.for("blot.tests.routePath");
const APP = Symbol.for("blot.tests.mountedApp");

function mountPath(args) {
  const first = args[0];
  if (typeof first === "string" || first instanceof RegExp) return first;
  if (Array.isArray(first) && first.length && typeof first[0] !== "function")
    return first;
  return "/";
}

if (!Router.prototype[PATH]) {
  Router.prototype[PATH] = true;

  const use = Router.prototype.use;
  Router.prototype.use = function (...args) {
    const from = this.stack.length;
    const result = use.apply(this, args);
    const path = mountPath(args);
    for (let i = from; i < this.stack.length; i++) this.stack[i][PATH] = path;
    return result;
  };

  const route = Router.prototype.route;
  Router.prototype.route = function (path) {
    const result = route.call(this, path);
    this.stack[this.stack.length - 1][PATH] = path;
    return result;
  };

  // app.use(path, otherApp) mounts a wrapper function; keep the app itself
  const appUse = express.application.use;
  express.application.use = function (...args) {
    const stack = this.router.stack;
    const from = stack.length;
    const result = appUse.apply(this, args);
    const apps = args.flat(Infinity).filter((fn) => fn && fn.handle && fn.set);
    for (let i = from; i < stack.length; i++) {
      if (stack[i].handle.name === "mounted_app") stack[i][APP] = apps.shift();
    }
    return result;
  };
}

module.exports = { PATH, APP };
