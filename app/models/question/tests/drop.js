describe("questions.drop", function () {
  require("./setup")();
  const client = require("../../client");
  const keys = require("../keys");
  const create = require("../create");
  const drop = require("../drop");
  const get = require("../get");
  const list = require("../list");
  const tags = require("../tags");

  it("deletes a question, its replies and their comments", async function () {
    const { id } = await create({ title: "How?", body: "Yes", tags: ["a"] });
    const reply = await create({ parent: id, body: "Like this" });
    const comment = await create({ parent: reply.id, body: "Thanks" });

    expect(await drop(id)).toBe(true);

    expect(await get(id)).toBe(null);
    for (const item of [id, reply.id, comment.id]) {
      expect(await client.exists(keys.item(item))).toBe(0);
      expect(await client.exists(keys.children(item))).toBe(0);
    }
    expect(await client.sIsMember(keys.all_questions, id)).toBeFalsy();
    for (const index of [
      keys.by_last_reply,
      keys.by_created,
      keys.by_number_of_replies,
    ])
      expect(await client.zScore(index, id)).toBe(null);
    expect((await list()).questions).toEqual([]);
  });

  it("removes a tag only when no other question uses it", async function () {
    const first = await create({ title: "1", body: "1", tags: ["a", "b"] });
    await create({ title: "2", body: "2", tags: ["b"] });

    await drop(first.id);

    const { tags: left } = await tags();
    expect(left.map(({ tag }) => tag)).toEqual(["b"]);
    expect(await client.exists(keys.by_tag("a"))).toBe(0);
  });

  it("leaves other questions alone", async function () {
    const first = await create({ title: "1", body: "1" });
    const second = await create({ title: "2", body: "2" });
    await create({ parent: second.id, body: "Reply" });

    await drop(first.id);

    const question = await get(second.id);
    expect(question.title).toBe("2");
    expect(question.replies.length).toBe(1);
  });

  it("returns false for a question that does not exist", async function () {
    expect(await drop("123")).toBe(false);
  });

  it("refuses to delete a reply", async function () {
    const { id } = await create({ title: "How?", body: "Yes" });
    const reply = await create({ parent: id, body: "Like this" });

    await expectAsync(drop(reply.id)).toBeRejectedWith(
      new Error(`Item ${reply.id} is a reply, not a question`)
    );
    expect(await get(reply.id)).not.toBe(null);
  });
});
