const client = require("../client");
const keys = require("./keys");

// Deletes a question with its replies and their comments, and takes it out of
// every index. A tag no other question uses goes too. Returns false if there
// is no such question. Only questions can be deleted, not replies.
module.exports = async (id) => {
  id = String(id);

  const question = await client.hGetAll(keys.item(id));

  if (!question || !Object.keys(question).length) return false;

  if (question.parent) throw new Error(`Item ${id} is a reply, not a question`);

  let tags;
  try {
    tags = JSON.parse(question.tags) || [];
  } catch (e) {
    tags = [];
  }

  const replies = await client.zRange(keys.children(id), 0, -1);
  const comments = (
    await Promise.all(
      replies.map((reply) => client.zRange(keys.children(reply), 0, -1))
    )
  ).flat();

  const multi = client.multi();

  for (const item of [id, ...replies, ...comments]) {
    multi.del(keys.item(item));
    multi.del(keys.children(item));
  }

  multi.sRem(keys.all_questions, id);
  multi.zRem(keys.by_last_reply, id);
  multi.zRem(keys.by_created, id);
  multi.zRem(keys.by_number_of_replies, id);

  for (const tag of tags) multi.zRem(keys.by_tag(tag), id);

  await multi.exec();

  for (const tag of tags) {
    if (!(await client.zCard(keys.by_tag(tag))))
      await client.sRem(keys.all_tags, tag);
  }

  return true;
};
