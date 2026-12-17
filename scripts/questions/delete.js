#!/usr/bin/env node

// Deletes questions, with their replies, by id or URL, or every empty one
// (no title, no text, and no reply with any text). Lists what it would
// delete unless given --apply.
//
//   node scripts/questions/delete.js 2593 https://blot.im/questions/2185
//   node scripts/questions/delete.js --empty --apply

const config = require("../../config");
const client = require("../../app/models/client");
const keys = require("../../app/models/question/keys");
const get = require("../../app/models/question/get");
const drop = require("../../app/models/question/drop");
const flushProxies = require("../../app/helper/flushProxies");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const empty = args.includes("--empty");
const ids = args
  .filter((arg) => !arg.startsWith("--"))
  .map((arg) => (arg.match(/(?:questions\/)?(\d+)\/?$/) || [])[1]);

const blank = (text) => !(text || "").trim();

const isEmpty = (question) =>
  blank(question.title) &&
  blank(question.body) &&
  question.replies.every((reply) => blank(reply.body));

async function main() {
  if ((!ids.length && !empty) || ids.includes(undefined)) {
    console.error(
      "Usage: node scripts/questions/delete.js [--empty] [<id or URL> ...] [--apply]"
    );
    process.exit(1);
  }

  const targets = [];

  for (const id of ids) {
    const question = await get(id);
    if (!question) console.error(`No question ${id}`);
    else if (question.parent) console.error(`${id} is a reply, not a question`);
    else targets.push(question);
  }

  if (empty) {
    for (const id of await client.sMembers(keys.all_questions)) {
      const question = await get(id);
      if (question && !question.parent && isEmpty(question))
        targets.push(question);
    }
  }

  for (const question of targets) {
    const title = question.title || "(no title)";
    const replies = question.replies.length;
    console.log(`${question.id}\t${title}\t${replies} replies`);
  }

  if (!apply) {
    console.log(`\n${targets.length} to delete. Run again with --apply.`);
    process.exit(0);
  }

  for (const question of targets) await drop(question.id);

  if (targets.length) await flushProxies(config.host);

  console.log(`\nDeleted ${targets.length}`);
  process.exit(0);
}

(async () => {
  try {
    await main();
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
})();
