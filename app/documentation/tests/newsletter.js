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
    const counts = await Promise.all([
      newsletter.send(letter),
      newsletter.send(letter),
    ]);

    expect(counts[0] + counts[1]).toBe(3);
    expect(
      this.send.calls
        .allArgs()
        .map((args) => args[2])
        .sort()
    ).toEqual(emails);
    expect(await newsletter.send(letter)).toBe(0);
  });

  it("stops on a failed send and never retries that address", async function () {
    this.send.and.callFake((locals) =>
      locals.email === "b@example.com"
        ? Promise.reject(new Error("Mailgun down"))
        : Promise.resolve({})
    );

    await expectAsync(newsletter.send(letter)).toBeRejectedWithError(
      /b@example\.com/
    );
    expect(await client.sIsMember(sentKey, "b@example.com")).toBe(true);

    this.send.calls.reset();
    this.send.and.returnValue(Promise.resolve({}));
    await newsletter.send(letter);
    expect(this.send.calls.allArgs().map((args) => args[2])).not.toContain(
      "b@example.com"
    );
    expect(await client.sCard(sentKey)).toBe(3);
  });

  it("refuses anything but a bare issue name", async function () {
    await expectAsync(
      newsletter.send("app/helper/email/newsletters/" + letter)
    ).toBeRejected();
    await expectAsync(newsletter.send("./" + letter)).toBeRejected();
    expect(this.send).not.toHaveBeenCalled();
  });

  it("tells the maintainer when a scheduled send fails", async function () {
    await client.set(newsletter.SCHEDULED, letter);
    this.send.and.returnValue(Promise.reject(new Error("Mailgun down")));

    await expectAsync(newsletter.sendScheduled(winter.date)).toBeRejected();
    expect(this.sentEmail).toHaveBeenCalledWith(
      null,
      jasmine.objectContaining({ letter, error: jasmine.any(String) })
    );
  });

  it("sends a scheduled issue on its day and clears the schedule", async function () {
    await client.set(newsletter.SCHEDULED, letter);

    expect(await newsletter.sendScheduled(winter.date)).toEqual({
      letter,
      sent: 3,
    });
    expect(await client.get(newsletter.SCHEDULED)).toBeNull();
    expect(this.sentEmail).toHaveBeenCalled();
  });

  it("sends nothing unless scheduled, on the day, with a file", async function () {
    // Not scheduled
    expect(await newsletter.sendScheduled(winter.date)).toBeUndefined();

    // Scheduled, but not its day
    await client.set(newsletter.SCHEDULED, letter);
    expect(
      await newsletter.sendScheduled(new Date("2099-12-01T12:00:00"))
    ).toBeUndefined();

    // Scheduled and its day, but no file
    await fs.remove(file);
    expect(await newsletter.sendScheduled(winter.date)).toBeUndefined();

    expect(this.send).not.toHaveBeenCalled();
    expect(await client.get(newsletter.SCHEDULED)).toBe(letter);
  });
});
