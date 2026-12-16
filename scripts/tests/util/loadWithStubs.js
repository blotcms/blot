// Loads a module as a fresh instance, with some of the modules it requires
// replaced by stubs. The file goes through Node's module loader, so the
// coverage run (nyc hooks Module._extensions) instruments it; running its
// source in a vm context would hide it from coverage.
//
//   const sync = loadWithStubs(require.resolve("../sync/sync"), {
//     "./util/limiter": fakeLimiter,
//     "models/blog": fakeBlog,
//   });
//
// A stub replaces a module by the file it resolves to, not by its name, so it
// matches however the loaded module spells its require. A key is resolved
// from the loaded file's directory, as that file's own require would be; a
// bare key that isn't a package or a built-in names a path inside app/, such
// as "models/blog". Any other require resolves as it would from the file
// itself. Each call returns a new instance, and nothing is added to
// require.cache.
//
// A key that resolves to nothing, or to a module the loaded file never
// requires, throws: a stub that can't match is a mistake in the spec.
const fs = require("fs");
const Module = require("module");
const path = require("path");

const APP = path.resolve(__dirname, "../../../app");

// The string literals the file passes to require(): the static ones, lazy
// requires inside functions included, which is enough to tell a stub that
// can match from one that can't
const REQUIRE = /\brequire\(\s*(["'`])([^"'`]+)\1\s*\)/g;

// The file name resolves to from the loaded module, as Node would. Only a
// stub key (inApp) falls back to app/: a bare app require in the module
// itself must fail here as it would in production.
function resolveFrom(instance, name, inApp = false) {
  try {
    return Module._resolveFilename(name, instance);
  } catch (err) {
    if (!inApp || name.startsWith(".") || path.isAbsolute(name)) return null;
    try {
      return require.resolve(path.join(APP, name));
    } catch (e) {
      return null;
    }
  }
}

module.exports = function loadWithStubs(file, stubs = {}) {
  const resolved = require.resolve(file);
  const instance = new Module(resolved, module);

  instance.filename = resolved;
  instance.paths = Module._nodeModulePaths(path.dirname(resolved));

  const required = new Set();
  for (const [, , name] of fs.readFileSync(resolved, "utf8").matchAll(REQUIRE))
    required.add(resolveFrom(instance, name));

  const byFile = new Map();
  for (const key of Object.keys(stubs)) {
    const target = resolveFrom(instance, key, true);
    if (!target)
      throw new Error(
        `loadWithStubs: the stub "${key}" for ${resolved} doesn't resolve to a module`
      );
    if (!required.has(target))
      throw new Error(
        `loadWithStubs: ${resolved} never requires the stub "${key}" (${target})`
      );
    byFile.set(target, stubs[key]);
  }

  const realRequire = instance.require.bind(instance);

  instance.require = (name) => {
    const target = resolveFrom(instance, name);
    return byFile.has(target) ? byFile.get(target) : realRequire(name);
  };

  instance.load(resolved);

  return instance.exports;
};
