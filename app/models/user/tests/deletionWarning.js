// Blot never deletes an account without warning it a week before
describe("user deletionWarning", function () {
  const deletionWarning = require("../deletionWarning");
  const prettyDate = require("helper/prettyDate");
  const client = require("models/client");
  const email = require("helper/email");
  const key = require("../key");

  const DAY = 24 * 60 * 60 * 1000;
  const uid = "user_deletion_warning_test";
  const user = { uid: uid };
  const now = Date.now();

  beforeEach(async function () {
    await deletionWarning.clear(uid);
    spyOn(email, "DELETION_WARNING").and.returnValue(Promise.resolve());
  });

  afterEach(async function () {
    await deletionWarning.clear(uid);
  });

  it("warns a week before the deletion, giving its date", async function () {
    const deletesAt = now + 7 * DAY;

    expect(await deletionWarning.send(user, deletesAt, now)).toBe(true);
    expect(email.DELETION_WARNING).toHaveBeenCalledWith(uid, {
      deletion: prettyDate(deletesAt),
    });
    expect((await deletionWarning.record(uid)).deleteAfter).toBe(deletesAt);
  });

  it("does not warn earlier than that", async function () {
    expect(await deletionWarning.send(user, now + 8 * DAY, now)).toBe(false);
    expect(email.DELETION_WARNING).not.toHaveBeenCalled();
    expect(await deletionWarning.record(uid)).toBeNull();
  });

  it("warns once", async function () {
    await deletionWarning.send(user, now + 3 * DAY, now);
    await deletionWarning.send(user, now + 3 * DAY, now + DAY);
    await Promise.all([
      deletionWarning.send(user, now + 3 * DAY, now),
      deletionWarning.send(user, now + 3 * DAY, now),
    ]);

    expect(email.DELETION_WARNING).toHaveBeenCalledTimes(1);
  });

  it("sends only one of two concurrent warnings", async function () {
    await Promise.all([
      deletionWarning.send(user, now + 3 * DAY, now),
      deletionWarning.send(user, now + 3 * DAY, now),
    ]);

    expect(email.DELETION_WARNING).toHaveBeenCalledTimes(1);
  });

  it("pushes a late deletion back to a week after the warning", async function () {
    await deletionWarning.send(user, now - 10 * DAY, now);

    expect((await deletionWarning.record(uid)).deleteAfter).toBe(now + 7 * DAY);
    expect(email.DELETION_WARNING.calls.argsFor(0)[1].deletion).toBe(
      prettyDate(now + 7 * DAY)
    );
  });

  it("allows the deletion only once the date the warning gave has come", async function () {
    expect(await deletionWarning.allowsDeletion(uid, now)).toBe(false);
    expect(await deletionWarning.holdReason(uid, now)).toContain(
      "not been warned"
    );

    await deletionWarning.send(user, now + 2 * DAY, now);

    expect(await deletionWarning.allowsDeletion(uid, now + 6 * DAY)).toBe(
      false
    );
    expect(await deletionWarning.allowsDeletion(uid, now + 7 * DAY)).toBe(true);
    expect(await deletionWarning.holdReason(uid, now + 7 * DAY)).toBeNull();
  });

  it("leaves no record and releases its claim when the email fails", async function () {
    email.DELETION_WARNING.and.callFake(async function () {
      throw new Error("Mailgun is down");
    });

    await expectAsync(
      deletionWarning.send(user, now + DAY, now)
    ).toBeRejected();

    expect(await deletionWarning.record(uid)).toBeNull();
    expect(await deletionWarning.allowsDeletion(uid, now + 30 * DAY)).toBe(
      false
    );
    expect(await client.exists(key.deletionWarningClaim(uid))).toBe(0);

    email.DELETION_WARNING.and.returnValue(Promise.resolve());

    expect(await deletionWarning.send(user, now + DAY, now)).toBe(true);
  });

  it("treats an unreadable record as no warning", async function () {
    await client.set(key.deletionWarning(uid), "not json");

    expect(await deletionWarning.allowsDeletion(uid, now + 30 * DAY)).toBe(
      false
    );
  });
});
