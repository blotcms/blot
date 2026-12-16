const screenshot = require("../index.js");
const fs = require("fs-extra");
const hashFile = require("../../hashFile");
const fixture = require("./fixture");

describe("screenshot plugin", function () {
  const { site, path, expectedPath } = fixture();

  it("creates matching screenshot", async function () {
    const expectedHash = await hashFile(expectedPath);
    await screenshot(site, path);
    expect(fs.existsSync(path)).toBe(true);
    const hash = await hashFile(path);

    if (hash !== expectedHash) {
      throw new Error(
        `Screenshot does not match expected hash, please check ./data/screenshot.png`
      );
    }

    fs.unlinkSync(path);
  });

  it("screenshots a page that responds with an error status", async function () {
    await screenshot(`${site}/not-found`, path);
    expect(fs.existsSync(path)).toBe(true);
    fs.unlinkSync(path);
  });
});

describe("screenshot.failureKind", function () {
  const kind = (code) =>
    screenshot.failureKind(new Error("net::ERR_" + code + " at https://x/"));

  it("treats broken HTTPS as permanent", function () {
    for (const code of [
      "CERT_AUTHORITY_INVALID",
      "SSL_PROTOCOL_ERROR",
      "SSL_UNRECOGNIZED_NAME_ALERT",
      "SSL_VERSION_OR_CIPHER_MISMATCH",
      "SSL_KEY_USAGE_INCOMPATIBLE",
      "BAD_SSL_CLIENT_AUTH_CERT",
    ])
      expect(kind(code)).toBe("permanent", code);
  });

  it("keeps transient network errors retryable", function () {
    for (const code of [
      "CONNECTION_RESET",
      "CONNECTION_REFUSED",
      "CONNECTION_CLOSED",
      "CONNECTION_TIMED_OUT",
      "NETWORK_CHANGED",
      "ADDRESS_UNREACHABLE",
      "HTTP2_PROTOCOL_ERROR",
    ])
      expect(kind(code)).toBe(null, code);
  });
});
