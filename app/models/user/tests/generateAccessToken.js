const client = require("models/client");
const key = require("../key");
const generateAccessToken = require("../generateAccessToken");
const checkAccessToken = require("../checkAccessToken");

describe("user generateAccessToken", function () {
  let generatedTokens = [];

  afterEach(async function () {
    for (let i = 0; i < generatedTokens.length; i++) {
      await client.del(key.accessToken(generatedTokens[i]));
    }
    generatedTokens = [];
  });

  it("generates a token with specified UID", async function () {
    const uid = "user_token_test";
    const token = await generateAccessToken({ uid: uid });
    generatedTokens.push(token);
    expect(token).toBeDefined();
    expect(token.length).toBe(32);
    const value = await client.get(key.accessToken(token));
    expect(value).toEqual(uid);
  });

  it("generates unique tokens", async function () {
    const token1 = await generateAccessToken({ uid: "user_unique_1" });
    const token2 = await generateAccessToken({ uid: "user_unique_2" });
    generatedTokens.push(token1, token2);
    expect(token1).not.toEqual(token2);
  });

  it("sets default TTL of 24 hours", async function () {
    const token = await generateAccessToken({ uid: "user_ttl_test" });
    generatedTokens.push(token);
    const ttl = await client.ttl(key.accessToken(token));
    expect(ttl).toBeGreaterThan(86000);
    expect(ttl).toBeLessThanOrEqual(86400);
  });

  it("respects custom expiry time", async function () {
    const token = await generateAccessToken({
      uid: "user_expiry_test",
      expires: 60,
    });
    generatedTokens.push(token);
    const ttl = await client.ttl(key.accessToken(token));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it("token is hex encoded", async function () {
    const token = await generateAccessToken({ uid: "user_hex_test" });
    generatedTokens.push(token);
    expect(/^[0-9a-f]+$/.test(token)).toBe(true);
  });
});

describe("user checkAccessToken integration", function () {
  it("validates and consumes a token", async function () {
    const uid = "user_check_token";
    const token = await generateAccessToken({ uid: uid });

    const result = await checkAccessToken(token);
    expect(result).toEqual(uid);

    const error = await checkAccessToken(token).then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("Invalid access token");
  });
});
