const crypto = require("crypto");
const config = require("../../../config");

// The JSON Web Token that signs requests as the GitHub App itself, rather
// than as one of its installations. GitHub accepts it only to mint
// installation tokens and read the App's own details (tokens.js), so it is
// made fresh for each mint and never stored.
//
// RS256 with the App's private key. iat is backdated 60 seconds to allow for
// clock drift between us and GitHub, and exp is 9 minutes ahead, under
// GitHub's 10 minute maximum.
module.exports = function appJWT(now = Date.now()) {
  const { app_id, private_key } = config.github;

  if (!app_id || !private_key) {
    const err = new Error("The GitHub App's ID or private key is not set");
    err.code = "GITHUB_NOT_CONFIGURED";
    throw err;
  }

  const seconds = Math.floor(now / 1000);
  const header = encode({ alg: "RS256", typ: "JWT" });
  const payload = encode({
    iat: seconds - 60,
    exp: seconds + 9 * 60,
    iss: /^\d+$/.test(String(app_id)) ? Number(app_id) : String(app_id),
  });

  const signature = crypto
    .createSign("RSA-SHA256")
    .update(header + "." + payload)
    .sign(private_key, "base64url");

  return header + "." + payload + "." + signature;
};

function encode(json) {
  return Buffer.from(JSON.stringify(json)).toString("base64url");
}
