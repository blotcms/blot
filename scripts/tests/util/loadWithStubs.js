// Loads a module as a fresh instance, with some of the modules it requires
// replaced by stubs. The file goes through Node's module loader, so the
// coverage run (nyc hooks Module._extensions) instruments it; running its
// source in a vm context would hide it from coverage.
//
//   const sync = loadWithStubs(require.resolve("../sync/sync"), {
//     "./util/limiter": fakeLimiter,
//   });
//
// A name in stubs gets its stub; any other require resolves as it would from
// the file itself. Each call returns a new instance, and nothing is added to
// require.cache.
const Module = require("module");
const path = require("path");

module.exports = function loadWithStubs(file, stubs = {}) {
  const resolved = require.resolve(file);
  const instance = new Module(resolved, module);

  instance.filename = resolved;
  instance.paths = Module._nodeModulePaths(path.dirname(resolved));

  const realRequire = instance.require.bind(instance);

  instance.require = (name) =>
    Object.prototype.hasOwnProperty.call(stubs, name)
      ? stubs[name]
      : realRequire(name);

  instance.load(resolved);

  return instance.exports;
};
