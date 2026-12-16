const client = require("models/client");
const key = require("../key");
const validate = require("../validate/index");

function validateUser(user, updates) {
  return validate(user, updates);
}

describe("user validate", function () {
  const uid = "user_validate_tst";
  const email = "validatetest@example.com";
  let extraCleanupKeys = [];

  function createUser(overrides) {
    return Object.assign(
      {
        uid: uid,
        email: email,
        blogs: [],
        isDisabled: false,
        lastSession: "",
        passwordHash: "hash123",
        created: Date.now(),
        welcomeEmailSent: true,
        subscription: {},
        paypal: {},
        paymentMethods: [],
      },
      overrides
    );
  }

  beforeEach(async function () {
    const user = createUser();
    await client.set(key.user(uid), JSON.stringify(user));
    await client.set(key.email(email), uid);
  });

  afterEach(async function () {
    await client.del(
      [key.user(uid), key.email(email)].concat(extraCleanupKeys)
    );
    extraCleanupKeys = [];
  });

  it("returns updated user and changes array", async function () {
    const user = createUser();
    const result = await validateUser(user, { lastSession: "new-session" });
    expect(result.user.lastSession).toEqual("new-session");
    expect(result.changes).toContain("lastSession");
  });

  it("validates string fields", async function () {
    const user = createUser();
    const result = await validateUser(user, { lastSession: "test" });
    expect(result.user.lastSession).toEqual("test");
  });

  it("validates boolean fields", async function () {
    const user = createUser();
    const result = await validateUser(user, { isDisabled: true });
    expect(result.user.isDisabled).toBe(true);
    expect(result.changes).toContain("isDisabled");
  });

  it("validates array fields", async function () {
    const user = createUser();
    const result = await validateUser(user, { blogs: ["blog1", "blog2"] });
    expect(result.user.blogs).toEqual(["blog1", "blog2"]);
    expect(result.changes).toContain("blogs");
  });

  it("validates object fields", async function () {
    const user = createUser();
    const subscription = { customer: "cus_new", status: "active" };
    const result = await validateUser(user, { subscription: subscription });
    expect(result.user.subscription).toEqual(subscription);
    expect(result.changes).toContain("subscription");
  });

  it("rejects invalid type for string field", async function () {
    const user = createUser();
    const error = await validateUser(user, { lastSession: 123 }).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
  });

  it("rejects invalid type for boolean field", async function () {
    const user = createUser();
    const error = await validateUser(user, { isDisabled: "true" }).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
  });

  it("rejects invalid type for array field", async function () {
    const user = createUser();
    const error = await validateUser(user, { blogs: "blog1" }).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
  });

  it("handles multiple updates", async function () {
    const user = createUser();
    const result = await validateUser(user, {
      lastSession: "new-session",
      isDisabled: true,
      blogs: ["blog1"],
    });
    expect(result.user.lastSession).toEqual("new-session");
    expect(result.user.isDisabled).toBe(true);
    expect(result.user.blogs).toEqual(["blog1"]);
    expect(result.changes.length).toBe(3);
  });

  it("includes fields in changes array even if value is same (for non-email fields)", async function () {
    const user = createUser({ lastSession: "same-session" });
    const result = await validateUser(user, { lastSession: "same-session" });
    expect(result.changes).toContain("lastSession");
  });

  it("does not include email in changes when normalized value is the same", async function () {
    const user = createUser({ email: "test@example.com" });
    const result = await validateUser(user, { email: "TEST@EXAMPLE.COM" });
    expect(result.changes).not.toContain("email");
    expect(result.user.email).toEqual("test@example.com");
  });

  it("mutates the user object", async function () {
    const user = createUser();
    await validateUser(user, { lastSession: "mutated" });
    expect(user.lastSession).toEqual("mutated");
  });

  it("uses field-specific validator for email", async function () {
    const user = createUser();
    const result = await validateUser(user, { email: "NEW@EXAMPLE.COM" });
    expect(result.user.email).toEqual("new@example.com");
  });

  it("rejects email in use by another user", async function () {
    const otherEmail = "other-validate@example.com";
    const otherUid = "user_other_valid";
    const otherUser = {
      uid: otherUid,
      email: otherEmail,
      blogs: [],
      isDisabled: false,
      lastSession: "",
      passwordHash: "hash123",
      subscription: {},
      paypal: {},
      paymentMethods: [],
    };
    await client.set(key.user(otherUid), JSON.stringify(otherUser));
    await client.set(key.email(otherEmail), otherUid);
    extraCleanupKeys.push(key.user(otherUid), key.email(otherEmail));

    const user = createUser();
    const error = await validateUser(user, { email: otherEmail }).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );

    expect(error).not.toBeNull();
    expect(error.code).toEqual("EEXISTS");
  });
});
