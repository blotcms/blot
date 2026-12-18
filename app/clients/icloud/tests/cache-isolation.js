// Specs which put a fake database in require.cache and load modules fresh
// under it forget, afterwards, every module first loaded meanwhile
// (scripts/tests/util/forgetLoaded.js). A module left behind keeps the fake:
// the contract's iCloud walk (sync/util/checkWeCanContinue.js) then called a
// fake with no get(), and failed, when such a spec had run first in the
// same process.
describe("icloud specs' fakes in require.cache", function () {
  const path = require("path");
  const forgetLoaded = require("../../../../scripts/tests/util/forgetLoaded");
  const checkPath = require.resolve("../sync/util/checkWeCanContinue");
  const databasePath = require.resolve("../database");

  let savedCheck;
  let savedDatabase;

  beforeEach(function () {
    savedCheck = require.cache[checkPath];
    savedDatabase = require.cache[databasePath];
    require(databasePath);
    delete require.cache[checkPath];
  });

  afterEach(function () {
    if (savedCheck) require.cache[checkPath] = savedCheck;
    else delete require.cache[checkPath];
    if (savedDatabase) require.cache[databasePath] = savedDatabase;
  });

  it("leave no module holding a fake once forgotten", async function () {
    const real = require.cache[databasePath];
    const forget = forgetLoaded(path.resolve(__dirname, ".."));

    // As resumeTransfers' spec fakes it: a database with no get()
    require.cache[databasePath] = {
      id: databasePath,
      filename: databasePath,
      loaded: true,
      exports: { iterate: async () => {} },
    };
    const poisoned = require(checkPath);
    require.cache[databasePath] = real;
    forget();

    const check = require(checkPath);

    expect(check).not.toBe(poisoned);
    let error = null;
    try {
      await check("no-such-blog")();
    } catch (err) {
      error = err;
    }
    // The real database: no account, rather than a fake with no get()
    expect(error && error.message).toBe("Blog not found");
  });
});
