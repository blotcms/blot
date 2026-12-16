const hashPassword = require("../hashPassword");
const checkPassword = require("../checkPassword");
const client = require("../../client");
const key = require("../key");

describe("user hashPassword", function () {
  it("generates a bcrypt hash", async function () {
    const password = "mysecretpassword";
    const hashedPassword = await hashPassword(password);
    expect(hashedPassword).toBeDefined();
    expect(hashedPassword.length).toBeGreaterThan(0);
    expect(hashedPassword).not.toEqual(password);
  });

  it("generates different hashes for the same password", async function () {
    const password = "samepassword";
    const hash1 = await hashPassword(password);
    const hash2 = await hashPassword(password);
    expect(hash1).not.toEqual(hash2);
  });

  it("handles empty password", async function () {
    const hashedPassword = await hashPassword("");
    expect(hashedPassword).toBeDefined();
    expect(hashedPassword.length).toBeGreaterThan(0);
  });

  it("handles special characters in password", async function () {
    const password = "p@$$w0rd!#$%^&*()";
    const hashedPassword = await hashPassword(password);
    expect(hashedPassword).toBeDefined();
    expect(hashedPassword).not.toEqual(password);
  });

  it("handles unicode characters in password", async function () {
    const password = "密码🔐émoji";
    const hashedPassword = await hashPassword(password);
    expect(hashedPassword).toBeDefined();
    expect(hashedPassword).not.toEqual(password);
  });

  it("rejects a password over the bcrypt byte limit", async function () {
    const { MAX_PASSWORD_LENGTH } = require("../auth-limits");
    const error = await hashPassword("a".repeat(MAX_PASSWORD_LENGTH + 1)).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Password is too long");
  });

  it("hashes a password at the bcrypt byte limit", async function () {
    const { MAX_PASSWORD_LENGTH } = require("../auth-limits");
    const hashedPassword = await hashPassword("a".repeat(MAX_PASSWORD_LENGTH));
    expect(hashedPassword).toBeDefined();
    expect(hashedPassword).not.toEqual("a".repeat(MAX_PASSWORD_LENGTH));
  });
});

describe("user checkPassword", function () {
  const uid = "user_checkpw_test";
  const password = "testpassword123";

  beforeEach(async function () {
    const passwordHash = await hashPassword(password);
    const user = {
      uid: uid,
      email: "checkpw@example.com",
      blogs: [],
      isDisabled: false,
      lastSession: "",
      passwordHash: passwordHash,
      subscription: {},
      paypal: {},
    };
    await client.set(key.user(uid), JSON.stringify(user));
  });

  afterEach(async function () {
    await client.del(key.user(uid));
  });

  it("returns true for correct password", async function () {
    const result = await checkPassword(uid, password);
    expect(result).toBe(true);
  });

  it("returns false for incorrect password", async function () {
    const result = await checkPassword(uid, "wrongpassword");
    expect(result).toBe(false);
  });

  it("returns false for empty password when user has a password set", async function () {
    const result = await checkPassword(uid, "");
    expect(result).toBe(false);
  });

  it("accepts a $2a$ hash made before bcryptjs 3 switched to $2b$", async function () {
    // Made by bcryptjs 2.4.3 from "testpassword123". Stored hashes from
    // before the upgrade keep the old prefix and must still verify.
    const legacyHash =
      "$2a$10$jI1DvYYQ4QK.DDlyg43kYuvddPQlOtmMePD3L4JLrR7gsuGgI2eWO";
    const user = JSON.parse(await client.get(key.user(uid)));
    user.passwordHash = legacyHash;
    await client.set(key.user(uid), JSON.stringify(user));

    expect(await checkPassword(uid, password)).toBe(true);
    expect(await checkPassword(uid, "wrongpassword")).toBe(false);
  });

  it("returns error for non-existent user", async function () {
    const error = await checkPassword("user_nonexistent", password).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("No user");
  });

  it("handles case-sensitive passwords correctly", async function () {
    const resultLower = await checkPassword(uid, password.toLowerCase());
    const resultUpper = await checkPassword(uid, password.toUpperCase());
    const resultCorrect = await checkPassword(uid, password);

    expect(resultCorrect).toBe(true);
    if (password !== password.toLowerCase()) {
      expect(resultLower).toBe(false);
    }
    if (password !== password.toUpperCase()) {
      expect(resultUpper).toBe(false);
    }
  });
});
