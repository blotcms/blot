// node scripts/email/newsletter                       lists the issues
// node scripts/email/newsletter <letter> --now        sends it now
// node scripts/email/newsletter <letter> --schedule   sends it on its solstice
//                                                     or equinox at 16:00 UTC
// node scripts/email/newsletter --unschedule          cancels that
// PREVIEW_NEWSLETTER=true node scripts/email/newsletter <letter>
//                                                     writes a preview
// Anything else is refused, so a typo never sends.
const fs = require("fs");
const path = require("path");
const moment = require("moment");
const client = require("../../app/models/client");
const newsletter = require("../../app/documentation/newsletter");

const args = process.argv.slice(2);
const preview = process.env.PREVIEW_NEWSLETTER === "true";

async function main() {
  if (!args.length) {
    for (const file of fs.readdirSync(newsletter.FOLDER))
      console.log("node scripts/email/newsletter", file);
    return;
  }

  if (args.length === 1 && args[0] === "--unschedule") {
    await client.del(newsletter.SCHEDULED);
    return console.log("Nothing is scheduled now");
  }

  const [letter, flag] = args;

  if (args.length === 2 && flag === "--schedule") {
    const next = newsletter.nextLetter();
    if (letter !== next.letter)
      throw new Error("The next issue is " + next.letter + ", not " + letter);
    if (!fs.existsSync(path.join(newsletter.FOLDER, letter)))
      throw new Error("No newsletter " + letter);
    const sendsAt = moment
      .utc(moment(next.date).format("YYYY-MM-DD"))
      .hour(newsletter.HOUR);
    if (moment.utc().isSameOrAfter(sendsAt))
      throw new Error("Today's send has passed: use " + letter + " --now");
    await client.set(newsletter.SCHEDULED, letter);
    return console.log(
      "Scheduled",
      letter,
      "for",
      moment(next.date).format("D MMMM YYYY"),
      "at " + newsletter.HOUR + ":00 UTC"
    );
  }

  if (
    (args.length === 2 && flag === "--now") ||
    (args.length === 1 && preview)
  ) {
    const { sent, failed } = await newsletter.send(letter, { preview });
    for (const { email, error } of failed)
      console.log("Failed", email + ":", error);
    return console.log("Sent", letter, "to", sent, "subscribers");
  }

  throw new Error(
    "Use <letter> --now, <letter> --schedule or --unschedule (see the top of this script)"
  );
}

main().then(
  () => process.exit(),
  (err) => {
    for (const { email, error } of err.failed || [])
      console.error("Failed", email + ":", error);
    console.error(err.message);
    process.exit(1);
  }
);
