const client = require("models/client");
const key = require("../key");
const validate = require("../validate/email");

describe("user validate email", function () {
  const uid = "user_validate_eml";
  const otherUid = "user_other_email";
  const email = "validate@example.com";
  const otherEmail = "other@example.com";
  const validUser = {
    uid: uid,
    email: email,
    blogs: [],
    isDisabled: false,
    lastSession: "",
    passwordHash: "hash123",
    subscription: {},
    paypal: {},
  };
  const otherUser = {
    uid: otherUid,
    email: otherEmail,
    blogs: [],
    isDisabled: false,
    lastSession: "",
    passwordHash: "hash123",
    subscription: {},
    paypal: {},
  };

  beforeEach(async function () {
    await client.set(key.user(uid), JSON.stringify(validUser));
    await client.set(key.email(email), uid);
    await client.set(key.user(otherUid), JSON.stringify(otherUser));
    await client.set(key.email(otherEmail), otherUid);
    await client.sAdd(key.uids, [uid, otherUid]);
  });

  afterEach(async function () {
    await client.del([
      key.user(uid),
      key.email(email),
      key.user(otherUid),
      key.email(otherEmail),
      key.email("new@example.com"),
      key.email("normalized@example.com"),
    ]);
    await client.sRem(key.uids, [uid, otherUid]);
  });

  it("returns error for empty email", async function () {
    const error = await validate(validUser, "").then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Please enter an email");
  });

  it("returns error for whitespace-only email", async function () {
    const error = await validate(validUser, "   ").then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Please enter an email");
  });

  it("returns error for invalid email format", async function () {
    const error = await validate(validUser, "notanemail").then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Please enter a valid email");
  });

  it("returns error for email without domain", async function () {
    const error = await validate(validUser, "user@").then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Please enter a valid email");
  });

  it("returns error for email without TLD", async function () {
    const error = await validate(validUser, "user@domain").then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Please enter a valid email");
  });

  it("returns error when email is already in use by another user", async function () {
    const error = await validate(validUser, otherEmail).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("This email is in use.");
    expect(error.code).toEqual("EEXISTS");
  });

  it("allows user to keep their own email", async function () {
    const result = await validate(validUser, email);
    expect(result).toEqual(email);
  });

  it("allows user to keep their own email with different case", async function () {
    const result = await validate(validUser, "VALIDATE@EXAMPLE.COM");
    expect(result).toEqual(email);
  });

  it("allows new unique email", async function () {
    const newEmail = "new@example.com";
    const result = await validate(validUser, newEmail);
    expect(result).toEqual(newEmail);
  });

  it("normalizes email to lowercase", async function () {
    const result = await validate(validUser, "NORMALIZED@EXAMPLE.COM");
    expect(result).toEqual("normalized@example.com");
  });

  it("trims whitespace from email", async function () {
    const result = await validate(validUser, "  new@example.com  ");
    expect(result).toEqual("new@example.com");
  });

  it("removes spaces within email", async function () {
    const result = await validate(validUser, "new @example.com");
    expect(result).toEqual("new@example.com");
  });

  it("handles combined normalization", async function () {
    const result = await validate(validUser, "  NEW @EXAMPLE.COM  ");
    expect(result).toEqual("new@example.com");
  });

  it("rejects an email over the RFC length limit", async function () {
    const { MAX_EMAIL_LENGTH } = require("../auth-limits");
    const tooLong =
      "a".repeat(MAX_EMAIL_LENGTH - "@example.com".length + 1) + "@example.com";
    const error = await validate(validUser, tooLong).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Email address is too long");
  });

  it("accepts an email at the RFC length limit", async function () {
    const { MAX_EMAIL_LENGTH } = require("../auth-limits");
    const atLimit =
      "a".repeat(MAX_EMAIL_LENGTH - "@example.com".length) + "@example.com";
    const result = await validate(validUser, atLimit);
    expect(result).toEqual(atLimit);
  });

  it("rejects a multi-byte email over the RFC octet limit", async function () {
    const { MAX_EMAIL_LENGTH } = require("../auth-limits");
    const local = "é".repeat(MAX_EMAIL_LENGTH / 2 - 5);
    const tooLong = local + "@example.com";
    expect(Buffer.byteLength(tooLong, "utf8")).toBeGreaterThan(
      MAX_EMAIL_LENGTH
    );
    const error = await validate(validUser, tooLong).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Email address is too long");
  });

  it("accepts valid email formats", async function () {
    const validEmails = [
      "user@domain.com",
      "user.name@domain.com",
      "user+tag@domain.com",
      "user@subdomain.domain.com",
      "user123@domain.co.uk",
    ];

    for (let i = 0; i < validEmails.length; i++) {
      const result = await validate(validUser, validEmails[i]);
      expect(result).toEqual(validEmails[i]);
    }
  });
});
