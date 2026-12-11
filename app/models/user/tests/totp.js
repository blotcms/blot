describe("user two-factor authentication", function () {
  global.test.user();

  var User = require("../index");
  var otp = require("../totp/otp");
  var client = require("models/client");
  var key = require("../key");

  // RFC 6238 appendix B, SHA-1: the secret "12345678901234567890" in base32
  var RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("makes the codes in RFC 6238", function () {
    expect(otp.generate(RFC_SECRET, 59 * 1000)).toBe("287082");
    expect(otp.generate(RFC_SECRET, 1111111109 * 1000)).toBe("081804");
    expect(otp.generate(RFC_SECRET, 1234567890 * 1000)).toBe("005924");
    expect(otp.generate(RFC_SECRET, 2000000000 * 1000)).toBe("279037");
  });

  it("accepts the codes either side of the current one, but no further", function () {
    var now = 1234567890 * 1000;
    var code = otp.generate(RFC_SECRET, now);

    expect(otp.verify(RFC_SECRET, code, now + 30 * 1000)).toBe(true);
    expect(otp.verify(RFC_SECRET, code, now - 30 * 1000)).toBe(true);
    expect(otp.verify(RFC_SECRET, code, now + 90 * 1000)).toBe(false);
    expect(otp.verify(RFC_SECRET, "12345", now)).toBe(false);
  });

  it("stores the secret encrypted and hides it from views", async function () {
    var secret = User.totp.generateSecret();
    var codes = await User.totp.enable(this.user.uid, secret);

    expect(codes.length).toBe(10);

    var user = await User.getById(this.user.uid);

    expect(user.totpEnabled).toBe(true);
    expect(user.totpSecret).not.toContain(secret);
    expect(User.totp.decryptSecret(user.totpSecret)).toBe(secret);

    User.extend(user);
    expect(user.totpSecret).toBeUndefined();
  });

  it("accepts a code from the app once", async function () {
    var secret = User.totp.generateSecret();
    await User.totp.enable(this.user.uid, secret);

    var code = otp.generate(secret);

    expect(await User.totp.check(this.user.uid, code)).toBe("app");
    expect(await User.totp.check(this.user.uid, code)).toBe(false);
  });

  it("accepts each backup code once, typed loosely", async function () {
    var codes = await User.totp.enable(
      this.user.uid,
      User.totp.generateSecret()
    );

    var loose = " " + codes[0].toUpperCase().replace("-", " ") + "\n";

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
    var old = await User.totp.enable(this.user.uid, User.totp.generateSecret());
    var codes = await User.totp.regenerateBackupCodes(this.user.uid);

    expect(await User.totp.check(this.user.uid, old[0])).toBe(false);
    expect(await User.totp.check(this.user.uid, codes[0])).toBe("backup");
  });

  it("turns off, removing the secret and backup codes", async function () {
    var secret = User.totp.generateSecret();
    var codes = await User.totp.enable(this.user.uid, secret);

    await User.totp.disable(this.user.uid);

    var user = await User.getById(this.user.uid);

    expect(user.totpEnabled).toBe(false);
    expect(user.totpSecret).toBe("");
    expect(await client.exists(key.totpBackupCodes(this.user.uid))).toBe(0);
    expect(await User.totp.check(this.user.uid, codes[0])).toBe(false);
    expect(await User.totp.check(this.user.uid, otp.generate(secret))).toBe(
      false
    );
  });

  it("gives older records two-factor authentication off on their next save", async function () {
    var record = JSON.parse(await client.get(key.user(this.user.uid)));
    delete record.totpEnabled;
    delete record.totpSecret;
    await client.set(key.user(this.user.uid), JSON.stringify(record));

    await User.set(this.user.uid, { lastSession: "x" });

    var user = await User.getById(this.user.uid);
    expect(user.totpEnabled).toBe(false);
    expect(user.totpSecret).toBe("");
  });
});
