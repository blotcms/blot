describe("user two-factor authentication", function () {
  global.test.user();

  const User = require("../index");
  const otp = require("../totp/otp");
  const client = require("models/client");
  const key = require("../key");

  // RFC 6238 appendix B, SHA-1: the secret "12345678901234567890" in base32
  const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("makes the codes in RFC 6238", function () {
    expect(otp.generate(RFC_SECRET, 59 * 1000)).toBe("287082");
    expect(otp.generate(RFC_SECRET, 1111111109 * 1000)).toBe("081804");
    expect(otp.generate(RFC_SECRET, 1234567890 * 1000)).toBe("005924");
    expect(otp.generate(RFC_SECRET, 2000000000 * 1000)).toBe("279037");
  });

  it("accepts the codes either side of the current one, but no further", function () {
    const now = 1234567890 * 1000;
    const code = otp.generate(RFC_SECRET, now);

    expect(otp.verify(RFC_SECRET, code, now + 30 * 1000)).toBe(true);
    expect(otp.verify(RFC_SECRET, code, now - 30 * 1000)).toBe(true);
    expect(otp.verify(RFC_SECRET, code, now + 90 * 1000)).toBe(false);
    expect(otp.verify(RFC_SECRET, "12345", now)).toBe(false);
  });

  it("stores the secret encrypted, outside the user record", async function () {
    const secret = User.totp.generateSecret();

    expect(await User.totp.isEnabled(this.user.uid)).toBe(false);

    const codes = await User.totp.enable(this.user.uid, secret);

    expect(codes.length).toBe(10);
    expect(await User.totp.isEnabled(this.user.uid)).toBe(true);

    const stored = await client.get(key.totpSecret(this.user.uid));

    expect(stored).not.toContain(secret);
    expect(User.totp.decryptSecret(stored)).toBe(secret);
    expect(await client.get(key.user(this.user.uid))).not.toContain(stored);
  });

  it("accepts a code from the app once", async function () {
    const secret = User.totp.generateSecret();
    await User.totp.enable(this.user.uid, secret);

    const code = otp.generate(secret);

    expect(await User.totp.check(this.user.uid, code)).toBe("app");
    expect(await User.totp.check(this.user.uid, code)).toBe(false);
  });

  it("accepts each backup code once, typed loosely", async function () {
    const codes = await User.totp.enable(
      this.user.uid,
      User.totp.generateSecret()
    );

    const loose = " " + codes[0].toUpperCase().replace("-", " ") + "\n";

    expect(await User.totp.check(this.user.uid, loose)).toBe("backup");
    expect(await User.totp.check(this.user.uid, codes[0])).toBe(false);
    expect(await User.totp.countBackupCodes(this.user.uid)).toBe(9);
  });

  it("rejects wrong codes", async function () {
    await User.totp.enable(this.user.uid, User.totp.generateSecret());

    expect(await User.totp.check(this.user.uid, "000000")).toBe(false);
    expect(await User.totp.check(this.user.uid, "aaaaa-bbbbb")).toBe(false);
    expect(await User.totp.check(this.user.uid, "")).toBe(false);
  });

  it("replaces unused backup codes with new ones", async function () {
    const old = await User.totp.enable(
      this.user.uid,
      User.totp.generateSecret()
    );
    const codes = await User.totp.regenerateBackupCodes(this.user.uid);

    expect(await User.totp.check(this.user.uid, old[0])).toBe(false);
    expect(await User.totp.check(this.user.uid, codes[0])).toBe("backup");
  });

  it("turns off, removing the secret and backup codes", async function () {
    const secret = User.totp.generateSecret();
    const codes = await User.totp.enable(this.user.uid, secret);

    await User.totp.disable(this.user.uid);

    expect(await User.totp.isEnabled(this.user.uid)).toBe(false);
    expect(await client.exists(key.totpBackupCodes(this.user.uid))).toBe(0);
    expect(await User.totp.check(this.user.uid, codes[0])).toBe(false);
    expect(await User.totp.check(this.user.uid, otp.generate(secret))).toBe(
      false
    );
  });
});
