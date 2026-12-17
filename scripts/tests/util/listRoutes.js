const { PATH, APP } = require("./recordRoutes");

// Every route an Express app or router answers, found by walking the
// routers' stacks: [{ method: "GET", path: "/sites/:handle/title" }, ...].
// Paths are joined from the mount paths recordRoutes.js noted; a layer
// mounted at a list of paths is listed under each, and one mounted at a
// RegExp under "/". Middleware that isn't a router is listed as "USE" (see
// visit below).
module.exports = function listRoutes(appOrRouter) {
  const routes = [];
  const root = appOrRouter.router || appOrRouter;

  if (!root.stack) throw new Error("listRoutes needs an Express app or router");

  walk(root.stack, "");

  return routes;

  function walk(stack, prefix) {
    for (const layer of stack) {
      if (layer[PATH] === undefined)
        throw new Error(
          "A route was added before scripts/tests/util/recordRoutes.js " +
            "was loaded, so its path is unknown"
        );

      for (const mounted of pathsOf(layer[PATH])) {
        visit(layer, prefix, join(prefix, mounted));
      }
    }
  }

  function visit(layer, prefix, path) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        routes.push({
          method: method === "_all" ? "ALL" : method.toUpperCase(),
          path,
        });
      }
      return;
    }

    const inner =
      (layer[APP] && layer[APP].router && layer[APP].router.stack) ||
      (layer.handle && Array.isArray(layer.handle.stack)
        ? layer.handle.stack
        : null);

    if (inner) return walk(inner, path);

    // Plain middleware mounted at a path answers whatever reaches it there
    // (a webhook handler, the Discover link, a redirect). Middleware mounted
    // at "/" of a router answers anything under the router's own path that
    // nothing before it answered (git's smart HTTP handler), or passes it on;
    // either way the router's path and anything below it is listed once.
    if (path === prefix || path === prefix + "/") {
      if (prefix) routes.push({ method: "USE", path: join(prefix, "/*rest") });
    } else {
      routes.push({ method: "USE", path });
    }
  }
};

function pathsOf(path) {
  if (Array.isArray(path)) return path.flatMap(pathsOf);
  if (typeof path === "string") return [path];
  return ["/"];
}

function join(prefix, path) {
  if (path === "/") return prefix || "/";
  return (prefix.replace(/\/$/, "") + path).replace(/\/{2,}/g, "/");
}
