describe("newsletter sending", function () {
  const fs = require("fs-extra");
  const path = require("path");
  const client = require("../../models/client");
  const Email = require("../../helper/email");
  const newsletter = require("../newsletter");

  // An issue far enough ahead that no real file has its name
  const winter = newsletter.nextLetter(new Date("2099-12-01T12:00:00"));
  const letter = winter.letter;
  const file = path.join(newsletter.FOLDER, letter);
  const sentKey = "newsletter:letter:" + letter;
  const emails = ["a@example.com", "b@example.com", "c@example.com"];
  const recipients = (spy) => spy.calls.allArgs().map((args) => args[2]);

  beforeEach(async function () {
    this.list = await client.sMembers(newsletter.LIST);
    await client.del([newsletter.LIST, sentKey, newsletter.SCHEDULED]);
    await client.sAdd(newsletter.LIST, emails);
    await fs.outputFile(file, "Test newsletter\n\nHello\n");
    this.send = spyOn(Email, "send").and.returnValue(Promise.resolve({}));
    this.sentEmail = spyOn(Email, "NEWSLETTER_SENT").and.returnValue(
      Promise.resolve()
    );
  });

  afterEach(async function () {
    await fs.remove(file);
    await client.del([newsletter.LIST, sentKey, newsletter.SCHEDULED]);
    if (this.list.length) await client.sAdd(newsletter.LIST, this.list);
  });

  it("names the issue for a solstice or equinox, and nothing on other days", function () {
    expect(winter.letter).toBe("2099-4-winter.txt");
    expect(newsletter.letterFor(winter.date)).toBe("2099-4-winter.txt");
    expect(
      newsletter.letterFor(new Date("2099-12-01T12:00:00"))
    ).toBeUndefined();
    expect(newsletter.nextLetter(new Date("2099-02-01T12:00:00")).letter).toBe(
      "2099-1-spring.txt"
    );
    expect(newsletter.nextLetter(new Date("2099-12-31T12:00:00")).letter).toBe(
      "2100-1-spring.txt"
    );
  });

  it("emails each subscriber once, however many runs overlap", async function () {
    const runs = await Promise.all([
      newsletter.send(letter),
      newsletter.send(letter),
    ]);

    expect(runs[0].sent + runs[1].sent).toBe(3);
    expect(recipients(this.send).sort()).toEqual(emails);
    expect((await newsletter.send(letter)).sent).toBe(0);
  });

  it("carries on past a failed address, and never retries it", async function () {
    // mailgun.js reports a dropped connection as a 400, like a refusal
    const dropped = Object.assign(new Error("ECONNRESET"), { status: 400 });
    this.send.and.callFake((locals) =>
      locals.email === "b@example.com"
        ? Promise.reject(dropped)
        : Promise.resolve({})
    );

    const { sent, failed } = await newsletter.send(letter);

    expect(sent).toBe(2);
    expect(failed).toEqual([{ email: "b@example.com", error: "ECONNRESET" }]);
    expect(await client.sIsMember(sentKey, "b@example.com")).toBe(true);

    this.send.calls.reset();
    this.send.and.returnValue(Promise.resolve({}));
    expect((await newsletter.send(letter)).sent).toBe(0);
    expect(this.send).not.toHaveBeenCalled();
  });

  it("stops when every send fails, and says which failed", async function () {
    const many = Array.from({ length: 12 }, (_, i) => "x" + i + "@example.com");
    await client.sAdd(newsletter.LIST, many);
    await client.set(newsletter.SCHEDULED, letter);
    this.send.and.returnValue(
      Promise.reject(Object.assign(new Error("Down"), { status: 503 }))
    );

    await expectAsync(
      newsletter.sendScheduled(winter.date)
    ).toBeRejectedWithError(/in a row/);
    expect(this.send.calls.count()).toBe(10);
    const [, locals] = this.sentEmail.calls.mostRecent().args;
    expect(locals.error).toMatch(/in a row/);
    expect(locals.failed.length).toBe(10);
  });

  it("leaves an address for the next run when its link can't be made", async function () {
    const hGet = client.hGet.bind(client);
    const failOnce = spyOn(client, "hGet").and.callFake((key, field) =>
      field === "b@example.com"
        ? Promise.reject(new Error("Redis blip"))
        : hGet(key, field)
    );

    await expectAsync(newsletter.send(letter)).toBeRejected();
    expect(await client.sIsMember(sentKey, "b@example.com")).toBe(false);

    failOnce.and.callFake(hGet);
    this.send.calls.reset();
    await newsletter.send(letter);
    expect(recipients(this.send)).toContain("b@example.com");
  });

  it("refuses anything but a bare issue name", async function () {
    await expectAsync(
      newsletter.send("app/helper/email/newsletters/" + letter)
    ).toBeRejected();
    await expectAsync(newsletter.send("./" + letter)).toBeRejected();
    expect(this.send).not.toHaveBeenCalled();
  });

  it("sends a scheduled issue on its day and clears the schedule", async function () {
    await client.set(newsletter.SCHEDULED, letter);

    expect(await newsletter.sendScheduled(winter.date)).toEqual({
      letter,
      sent: 3,
      failed: [],
    });
    expect(await client.get(newsletter.SCHEDULED)).toBeNull();
    expect(this.sentEmail).toHaveBeenCalledWith(
      null,
      jasmine.objectContaining({ letter, sent: 3 })
    );
  });

  it("sends nothing unless scheduled, on the day", async function () {
    // Not scheduled
    expect(await newsletter.sendScheduled(winter.date)).toBeUndefined();

    // Scheduled, but not its day
    await client.set(newsletter.SCHEDULED, letter);
    expect(
      await newsletter.sendScheduled(new Date("2099-12-01T12:00:00"))
    ).toBeUndefined();

    expect(this.send).not.toHaveBeenCalled();
    expect(this.sentEmail).not.toHaveBeenCalled();
    expect(await client.get(newsletter.SCHEDULED)).toBe(letter);
  });

  it("tells the maintainer when a scheduled issue's file is missing", async function () {
    await client.set(newsletter.SCHEDULED, letter);
    await fs.remove(file);

    await expectAsync(newsletter.sendScheduled(winter.date)).toBeRejected();
    expect(this.sentEmail).toHaveBeenCalledWith(
      null,
      jasmine.objectContaining({ letter, error: jasmine.any(String) })
    );
    expect(this.send).not.toHaveBeenCalled();
  });

  it("tells the maintainer when a scheduled send fails", async function () {
    await client.set(newsletter.SCHEDULED, letter);
    spyOn(client, "sMembers").and.returnValue(
      Promise.reject(new Error("Redis down"))
    );

    await expectAsync(newsletter.sendScheduled(winter.date)).toBeRejected();
    expect(this.sentEmail).toHaveBeenCalledWith(
      null,
      jasmine.objectContaining({ letter, error: jasmine.any(String) })
    );
  });
});
