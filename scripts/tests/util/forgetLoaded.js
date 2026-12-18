// For a spec which puts fakes in require.cache and loads a module fresh under
// them: whatever that module requires which wasn't loaded yet is loaded then
// too, holding the fakes, and stays in the cache once the spec has put the
// real modules back, so a later spec in the same process gets the fakes.
// Call this before the fakes go in; the function it returns removes from the
// cache every module under `directory` first loaded since, so the next require
// of one loads it afresh.
//
//   let forget;
//   beforeEach(() => (forget = forgetLoaded(path.resolve(__dirname, ".."))));
//   afterEach(() => forget());
const path = require("path");

module.exports = function forgetLoaded(directory) {
  const prefix = path.resolve(directory) + path.sep;
  const before = new Set(Object.keys(require.cache));

  return function forget() {
    for (const file of Object.keys(require.cache))
      if (!before.has(file) && file.startsWith(prefix))
        delete require.cache[file];
  };
};
