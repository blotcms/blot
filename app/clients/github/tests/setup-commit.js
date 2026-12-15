describe("github setup: commit with read and progress", function () {
  const api = require("clients/github/api");
  const database = require("clients/github/database");
  const hashes = require("clients/github/util/hashes");
  const commitChanges = require("clients/github/commit");

  global.test.blog();

  beforeEach(async function () {
    spyOn(api, "installationToken").and.returnValue(Promise.resolve("t"));
    spyOn(api, "getBranch").and.returnValue(
      Promise.resolve({ name: "main", sha: "c1", tree_sha: "t1" })
    );
    spyOn(api, "getTree").and.returnValue(
      Promise.resolve({ sha: "t1", truncated: false, tree: [] })
    );
    spyOn(api, "createTree").and.returnValue(Promise.resolve({ sha: "t2" }));
    spyOn(api, "createCommit").and.returnValue(Promise.resolve({ sha: "c2" }));
    spyOn(api, "updateRef").and.returnValue(Promise.resolve({}));

    await database.set(this.blog.id, {
      installation_id: 1,
      owner: "o",
      repo: "r",
      repo_id: 1e6 + Math.floor(Math.random() * 1e9),
      branch: "main",
    });
  });

  afterEach(async function () {
    await database.drop(this.blog.id);
    await hashes.drop(this.blog.id);
  });

  it("reads each file only when it is uploaded and reports progress", async function () {
    const order = [];

    spyOn(api, "createBlob").and.callFake(async (t, o, r, bytes) => {
      order.push("blob " + bytes.toString());
      return "sha-" + bytes.toString();
    });

    const progress = [];
    const result = await commitChanges(
      this.blog.id,
      ["a", "b"].map((name) => ({
        path: "/" + name + ".txt",
        read: async () => {
          order.push("read " + name);
          return Buffer.from(name);
        },
      })),
      {
        replace: true,
        message: "Add files from Blot",
        progress: (done, total, path) => progress.push([done, total, path]),
      }
    );

    expect(result.sha).toBe("c2");
    expect(order).toEqual(["read a", "blob a", "read b", "blob b"]);
    expect(progress).toEqual([
      [1, 2, "a.txt"],
      [2, 2, "b.txt"],
    ]);
    expect(api.createCommit).toHaveBeenCalledTimes(1);
    expect(api.createCommit.calls.mostRecent().args[3].message).toBe(
      "Add files from Blot"
    );
  });
});
