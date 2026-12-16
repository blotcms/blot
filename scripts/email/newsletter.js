const send = require("../../app/helper/email").send;
const letter = process.argv[2];
const fs = require("fs");
const config = require("../../app/config");
const client = require("../../app/models/client");
const newsletter = require("../../app/documentation/newsletter");

if (!letter) {
  console.log("Select an email to send:");
  fs.readdirSync(__dirname + "/../../app/helper/email/newsletters").forEach(
    function (letter) {
      console.log("node scripts/email/newsletter", letter);
    }
  );
  process.exit();
}

main(letter).then(
  function () {
    console.log("All emails delivered!");
    process.exit();
  },
  function (err) {
    console.error(err);
    process.exit(1);
  }
);

async function main(letter) {
  const emailPath = __dirname + "/../../app/helper/email/newsletters/" + letter;

  if (!fs.statSync(emailPath).isFile()) throw new Error("Not a file");

  let emails = await getAllSubscribers();

  console.log(
    "Sending " + letter + " out to " + emails.length + " subscribers"
  );

  // Checked in parallel, and the order of the list is kept
  const unsent = await Promise.all(emails.map((email) => alreadySent(email)));
  emails = emails.filter((email, i) => unsent[i]);

  // When we want to preview a newsletter before it goes out
  if (process.env.PREVIEW_NEWSLETTER === "true") {
    emails = ["example@example.com"];
  }

  for (const email of emails) {
    console.log("Sending", email);

    // Each subscriber's own link, in the footer and the List-Unsubscribe
    // header. A preview gets a dummy one, so it stores no token.
    const unsubscribe =
      process.env.PREVIEW_NEWSLETTER === "true"
        ? "https://" + config.host + "/updates/cancel/preview"
        : await newsletter.unsubscribeLink(email);

    await send({ email: email, unsubscribe: unsubscribe }, emailPath, email);

    console.log(". Email sent to", email);
    await client.sAdd("newsletter:letter:" + letter, email);
  }
}

function getAllSubscribers() {
  return client.sMembers(newsletter.LIST);
}

async function alreadySent(email) {
  const member = await client.sIsMember("newsletter:letter:" + letter, email);
  if (member) console.log("Email already sent to", email);
  return !member;
}
