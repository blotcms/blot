const fs = require("fs");
const vm = require("vm");
const { createRequire } = require("module");

function load(file, stubs) {
  const module = { exports: {} };
  const resolved = require.resolve(file);
  // What isn't stubbed is required as the module itself would
  const requireFromFile = createRequire(resolved);
  vm.runInNewContext(fs.readFileSync(resolved, "utf8"), {
    module,
    exports: module.exports,
    console,
    require: (name) =>
      Object.prototype.hasOwnProperty.call(stubs, name)
        ? stubs[name]
        : requireFromFile(name),
  });
  return module.exports;
}

// database stubbed with the accounts given ({ blogID: account }), recording
// what is deleted and reset
function fakeDatabase(accounts) {
  const calls = {
    deleted: [],
    dirtyForgotten: [],
    reset: [],
    forgotOwn: [],
    hashesDropped: [],
    order: [],
  };
  const database = {
    blog: {
      get: async (blogID) => accounts[blogID] || null,
      delete: async (blogID) => {
        calls.order.push("delete");
        calls.deleted.push(blogID);
        delete accounts[blogID];
      },
      iterate: async (callback) => {
        for (const [blogID, account] of Object.entries(accounts))
          await callback(blogID, account);
      },
    },
    dirty: {
      forget: async (blogID) => {
        calls.order.push("dirty");
        calls.dirtyForgotten.push(blogID);
      },
    },
    folder: (folderId, blogID) => ({
      reset: async (options) => {
        calls.order.push("reset");
        calls.reset.push({ folderId, blogID, options });
      },
      forgetOwn: async () => calls.forgotOwn.push({ folderId, blogID }),
    }),
    calls,
  };
  return { database, calls };
}

const loadForget = (database) =>
  load("../forget", {
    "./database": database,
    "./database/docImages": { drop: async () => {} },
    "./util/hashes": {
      drop: async (blogID) => {
        database.calls.hashesDropped.push(blogID);
        database.calls.order.push("hashes");
      },
    },
  });

function loadDisconnect(database) {
  const removed = [];
  const set = [];
  const accessRemoved = [];
  const disconnect = load("../disconnect", {
    "./database": database,
    "./forget": loadForget(database),
    "./serviceAccount/removeFolderAccess": async (account) =>
      accessRemoved.push({
        folderId: account.folderId,
        serviceAccountId: account.serviceAccountId,
      }),
    "../../sync/seize": async (blogID, fn) => fn(),
    "../util/placeholders": {
      removeAtDisconnect: async (blogID) => removed.push(blogID),
    },
    "../../models/blog": {
      set: async (blogID, data) => set.push([blogID, data]),
    },
  });
  return { disconnect, removed, set, accessRemoved };
}

describe("Drive disconnect", function () {
  it("forgets the blog's records, removes its placeholders and clears its client", async function () {
    const { database, calls } = fakeDatabase({
      "blog-1": { folderId: "folder-1", serviceAccountId: "account" },
    });
    const { disconnect, removed, set, accessRemoved } =
      loadDisconnect(database);

    await disconnect("blog-1");

    expect(calls.deleted).toEqual(["blog-1"]);
    expect(calls.reset).toEqual([
      { folderId: "folder-1", blogID: "blog-1", options: undefined },
    ]);
    expect(removed).toEqual(["blog-1"]);
    expect(set).toEqual([["blog-1", { client: "" }]]);
    expect(accessRemoved).toEqual([
      { folderId: "folder-1", serviceAccountId: "account" },
    ]);
  });

  it("keeps access to a folder another blog syncs on the same service account", async function () {
    const { database } = fakeDatabase({
      "blog-1": { folderId: "folder-1", serviceAccountId: "account" },
      "blog-2": { folderId: "folder-1", serviceAccountId: "account" },
    });
    const { disconnect, accessRemoved } = loadDisconnect(database);

    await disconnect("blog-1");

    expect(accessRemoved).toEqual([]);
  });

  it("removes access when the other blog uses a different service account", async function () {
    const { database } = fakeDatabase({
      "blog-1": { folderId: "folder-1", serviceAccountId: "account" },
      "blog-2": { folderId: "folder-1", serviceAccountId: "other" },
    });
    const { disconnect, accessRemoved } = loadDisconnect(database);

    await disconnect("blog-1");

    expect(accessRemoved).toEqual([
      { folderId: "folder-1", serviceAccountId: "account" },
    ]);
  });

  it("removes no access for a blog with no Drive account", async function () {
    const { database } = fakeDatabase({});
    const { disconnect, accessRemoved, set } = loadDisconnect(database);

    await disconnect("blog-1");

    expect(accessRemoved).toEqual([]);
    expect(set).toEqual([["blog-1", { client: "" }]]);
  });
});

describe("Drive folder access removal", function () {
  function loadRemove(drive) {
    return load("../serviceAccount/removeFolderAccess", {
      "./createDriveClient": async () => drive,
      "../../../helper/clfdate": () => "",
    });
  }

  function fakeDrive({ deleteError } = {}) {
    const deleted = [];
    return {
      deleted,
      about: {
        get: async () => ({ data: { user: { permissionId: "perm-1" } } }),
      },
      permissions: {
        delete: async (params) => {
          if (deleteError) throw deleteError;
          deleted.push(params);
        },
      },
    };
  }

  it("deletes the service account's own permission on the folder", async function () {
    const drive = fakeDrive();

    await loadRemove(drive)({
      folderId: "folder-1",
      serviceAccountId: "account",
    });

    expect(drive.deleted).toEqual([
      { fileId: "folder-1", permissionId: "perm-1", supportsAllDrives: true },
    ]);
  });

  it("swallows Drive's errors, so a disconnect still finishes", async function () {
    const error = Object.assign(new Error("insufficientFilePermissions"), {
      code: 403,
    });
    spyOn(console, "error");

    await loadRemove(fakeDrive({ deleteError: error }))({
      folderId: "folder-1",
      serviceAccountId: "account",
    });

    expect(console.error).toHaveBeenCalled();
  });

  it("is quiet when the folder is no longer shared", async function () {
    const error = Object.assign(new Error("not found"), { code: 404 });
    spyOn(console, "error");

    await loadRemove(fakeDrive({ deleteError: error }))({
      folderId: "folder-1",
      serviceAccountId: "account",
    });

    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("Drive forget", function () {
  it("deletes the account, its dirty directories and its folder's mapping", async function () {
    const { database, calls } = fakeDatabase({
      "blog-1": { folderId: "folder-1", serviceAccountId: "account" },
    });

    await loadForget(database)("blog-1");

    expect(calls.deleted).toEqual(["blog-1"]);
    expect(calls.dirtyForgotten).toEqual(["blog-1"]);
    expect(calls.hashesDropped).toEqual(["blog-1"]);
    expect(calls.reset).toEqual([
      { folderId: "folder-1", blogID: "blog-1", options: undefined },
    ]);
    // The account names the folder, so it goes last
    expect(calls.order).toEqual(["reset", "dirty", "hashes", "delete"]);
  });

  it("keeps a folder's mapping another blog's account still names", async function () {
    const { database, calls } = fakeDatabase({
      "blog-1": { folderId: "folder-1" },
      "blog-2": { folderId: "folder-1" },
    });

    await loadForget(database)("blog-1");

    expect(calls.deleted).toEqual(["blog-1"]);
    expect(calls.reset).toEqual([]);
    expect(calls.forgotOwn).toEqual([
      { folderId: "folder-1", blogID: "blog-1" },
    ]);
  });

  it("does nothing more for a blog with no Drive account", async function () {
    const { database, calls } = fakeDatabase({});

    await loadForget(database)("blog-1");

    expect(calls.deleted).toEqual(["blog-1"]);
    expect(calls.dirtyForgotten).toEqual(["blog-1"]);
    expect(calls.reset).toEqual([]);
  });
});
