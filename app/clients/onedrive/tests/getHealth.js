const health = require("../../health");
const database = require("../database");
const getHealth = require("../getHealth");
const getFolderUrl = require("../getFolderUrl");

describe("onedrive getHealth", function () {
  global.test.blog();

  async function save(blogID, changes) {
    return database.set(
      blogID,
      Object.assign(
        {
          account_id: "health-" + blogID,
          email: "a@example.com",
          refresh_token: "refresh",
          access_token: "access",
          folder_id: "folder",
        },
        changes
      )
    );
  }

  afterEach(async function () {
    await database.drop(this.blog.id);
  });

  it("is ok without an account or an error", async function () {
    expect(await getHealth(this.blog.id)).toEqual(health.ok());
    await save(this.blog.id, { error_code: 0 });
    expect(await getHealth(this.blog.id)).toEqual(health.ok());
  });

  it("reports a rejected sign-in with its start time", async function () {
    await save(this.blog.id, {
      error_code: 401,
      error_source: "auth",
      error_since: 123,
    });
    const result = await getHealth(this.blog.id);
    expect(result.state).toBe(health.STATES.ERROR);
    expect(result.issues[0].code).toBe(health.CODES.REAUTH_REQUIRED);
    expect(result.issues[0].since).toBe(123);
  });

  it("reports a missing folder and a full OneDrive", async function () {
    await save(this.blog.id, { error_code: 404, error_source: "delta" });
    expect((await getHealth(this.blog.id)).issues[0].code).toBe(
      health.CODES.SOURCE_MISSING
    );
    await save(this.blog.id, { error_code: 507, error_source: "apply" });
    expect((await getHealth(this.blog.id)).issues[0].code).toBe(
      health.CODES.QUOTA_EXCEEDED
    );
  });

  it("ignores codes that aren't the person's to fix", async function () {
    await save(this.blog.id, { error_code: 500, error_source: "apply" });
    expect(await getHealth(this.blog.id)).toEqual(health.ok());
  });

  it("reports an unfinished transfer when nothing holds the lock", async function () {
    await save(this.blog.id, { transfer_pending: true });
    const result = await getHealth(this.blog.id);
    expect(result.state).toBe(health.STATES.ERROR);
    expect(result.issues[0].code).toBe(health.CODES.TRANSFER_INCOMPLETE);
  });

  it("reports syncing while the folder lock is held", async function () {
    await save(this.blog.id, { transfer_pending: true });
    const sync = require("../../../sync");
    let result;
    await sync(this.blog.id, async () => {
      result = await getHealth(this.blog.id);
    });
    expect(result.state).toBe(health.STATES.SYNCING);
  });

  it("gives the folder's web address, or null", async function () {
    expect(await getFolderUrl(this.blog.id)).toBe(null);
    await save(this.blog.id, { folder_url: "https://1drv.ms/f/abc" });
    expect(await getFolderUrl(this.blog.id)).toBe("https://1drv.ms/f/abc");
  });
});
