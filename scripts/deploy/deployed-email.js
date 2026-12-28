// Sends the one "Deployed" email for a deploy. Run by blot-deploy
// (config/host/scripts/blot-deploy.sh) in a unit with `docker exec`, once
// blue-green.sh has replaced both units. The units themselves no longer email when they start
// on a new release, only when they restart on the same one (app/index.js).
//
// usage: node deployed-email.js <commit sha> <commit subject, base64> [<mode> <key> <from>]
//
// The subject is base64 so it survives the shell on the host whatever
// characters it holds. The image has no git history, so blot-deploy reads it.
// mode is maintainer or agent, key the ssh key's fingerprint and from the
// address the deploy was asked from; "-" when unknown.

const email = require("../../app/helper/email");

const REPOSITORY = "https://github.com/blotcms/blot";

async function main() {
  const [sha, encodedSubject = "", ...who] = process.argv.slice(2);
  // Plain words only, as blot-deploy passes them
  const [by, key, from] = who.map((value) =>
    /^[\w.:+/=-]{1,100}$/.test(value) && value !== "-" ? value : ""
  );

  if (!/^[0-9a-f]{40}$/.test(sha || "")) {
    throw new Error("usage: deployed-email.js <commit sha> <subject, base64>");
  }

  await email.DEPLOYED(null, {
    shortSha: sha.slice(0, 7),
    url: `${REPOSITORY}/commit/${sha}`,
    subject: Buffer.from(encodedSubject, "base64").toString("utf8").trim(),
    by,
    key,
    from,
  });
}

(async () => {
  try {
    await main();
    process.exit(0);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
})();
