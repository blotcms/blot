// will randomize all the dates associated with each blog post
// useful for testing template designs

const get = require("../get/blog");
const moment = require("moment");
const Entries = require("../../app/models/entries");
const Entry = require("../../app/models/entry");

const identifier = process.argv[2];
let limit = process.argv[3];
const end = moment();

if (limit) {
  limit = moment(new Date(limit));
} else {
  limit = moment().subtract(2, "years");
}

console.log("Randomizing dates for all entries without date metadata...");
console.log("Start date: " + limit.format());
console.log("End date: " + end.format());

async function getBlog(identifier) {
  const { blog } = await get(identifier);
  return blog;
}

function eachEntry(blogID, doThis) {
  return Entries.each(blogID, doThis);
}

async function setEntry(blogID, path, updates) {
  await Entry.set(blogID, path, updates);
}

async function main() {
  const blog = await getBlog(identifier);

  await eachEntry(blog.id, async function (entry) {
    if (entry.deleted || entry.draft || entry.scheduled || entry.page) return;

    // if (entry.metadata.date) return next();

    const newDateStamp =
      limit.valueOf() +
      Math.floor(Math.random() * (end.valueOf() - limit.valueOf()));

    // console.log(newDateStamp, moment(newDateStamp).format(), entry.path);

    await setEntry(blog.id, entry.path, { dateStamp: newDateStamp });
  });

  console.log("Complete!");
  process.exit();
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
