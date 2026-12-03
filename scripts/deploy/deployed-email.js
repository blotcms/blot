// Sends the one "Deployment successful" email for a deploy. Run by
// scripts/deploy/units.sh in a unit with `docker exec`, once blue-green.sh has
// replaced both units. The units themselves no longer email when they start
// on a new release, only when they restart on the same one (app/index.js).
//
// usage: node deployed-email.js <commit sha> <commit subject, base64>
//
// The subject is base64 so it survives ssh and the shell on the host whatever
// characters it holds. The image has no git history, so units.sh reads it.

const email = require("helper/email");

const REPOSITORY = "https://github.com/blotcms/blot";

async function main() {
  const [sha, encodedSubject = ""] = process.argv.slice(2);

  if (!/^[0-9a-f]{40}$/.test(sha || "")) {
    throw new Error("usage: deployed-email.js <commit sha> <subject, base64>");
  }

  await email.DEPLOYED(null, {
    shortSha: sha.slice(0, 7),
    url: `${REPOSITORY}/commit/${sha}`,
    subject: Buffer.from(encodedSubject, "base64").toString("utf8").trim(),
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
