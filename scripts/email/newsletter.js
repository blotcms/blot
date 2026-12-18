// node scripts/email/newsletter                       lists the issues
// node scripts/email/newsletter <letter>              sends it now
// node scripts/email/newsletter <letter> --schedule   sends it on its solstice
//                                                     or equinox at 16:00 UTC
// node scripts/email/newsletter --unschedule          cancels that
// PREVIEW_NEWSLETTER=true writes a preview instead of sending.
const fs = require("fs");
const moment = require("moment");
const client = require("../../app/models/client");
const newsletter = require("../../app/documentation/newsletter");

const [letter, flag] = process.argv.slice(2);

async function main() {
  if (letter === "--unschedule") {
    await client.del(newsletter.SCHEDULED);
    return console.log("Nothing is scheduled now");
  }

  if (!letter) {
    for (const file of fs.readdirSync(newsletter.FOLDER))
      console.log("node scripts/email/newsletter", file);
    return;
  }

  if (flag === "--schedule") {
    const next = newsletter.nextLetter();
    if (letter !== next.letter)
      throw new Error("The next issue is " + next.letter + ", not " + letter);
    if (!fs.existsSync(newsletter.FOLDER + "/" + letter))
      throw new Error("No newsletter " + letter);
    await client.set(newsletter.SCHEDULED, letter);
    return console.log(
      "Scheduled",
      letter,
      "for",
      moment(next.date).format("D MMMM YYYY"),
      "at 16:00 UTC"
    );
  }

  const preview = process.env.PREVIEW_NEWSLETTER === "true";
  const sent = await newsletter.send(letter, { preview });
  console.log("Sent", letter, "to", sent, "subscribers");
}

main().then(
  () => process.exit(),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
