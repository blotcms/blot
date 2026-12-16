// Blot never deletes an account without warning it a week before
describe("user deletionWarning", function () {
  const deletionWarning = require("../deletionWarning");
  const deletionDates = require("../deletionDates");
  const prettyDate = require("../../../helper/prettyDate");
  const client = require("../../client");
  const email = require("../../../helper/email");
  const key = require("../key");

  const DAY = 24 * 60 * 60 * 1000;
  const uid = "user_deletion_warning_test";
  const user = { uid: uid };
  const now = Date.now();

  // What the email module resolves to once Mailgun has accepted a message
  const SENT = Promise.resolve([{ id: "<message@mailgun>" }]);

  beforeEach(async function () {
    await deletionWarning.clear(uid);
    spyOn(email, "DELETION_WARNING").and.returnValue(SENT);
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

    const record = await deletionWarning.record(uid);
    expect(record.deleteAfter).toBe(deletesAt);
    expect(record.deletesAt).toBe(deletesAt);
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
    const dueAt = now + 2 * DAY;

    expect(await deletionWarning.allowsDeletion(uid, dueAt, now)).toBe(false);
    expect(await deletionWarning.holdReason(uid, dueAt, now)).toContain(
      "not been warned"
    );

    await deletionWarning.send(user, dueAt, now);

    expect(
      await deletionWarning.allowsDeletion(uid, dueAt, now + 6 * DAY)
    ).toBe(false);
    expect(
      await deletionWarning.allowsDeletion(uid, dueAt, now + 7 * DAY)
    ).toBe(true);
    expect(
      await deletionWarning.holdReason(uid, dueAt, now + 7 * DAY)
    ).toBeNull();
  });

  it("counts a warning only for the closure it was sent for", async function () {
    const dueAt = now + 2 * DAY;

    await deletionWarning.send(user, dueAt, now);

    // A payment retry nudging the schedule by a day is the same closure
    expect(
      await deletionWarning.allowsDeletion(uid, dueAt + DAY, now + 8 * DAY)
    ).toBe(true);

    // A closure months later is not, and is warned of its own
    const later = now + 90 * DAY;
    expect(
      await deletionWarning.allowsDeletion(uid, later, later + 8 * DAY)
    ).toBe(false);
    expect(await deletionWarning.send(user, later, later - DAY)).toBe(true);
    expect(email.DELETION_WARNING).toHaveBeenCalledTimes(2);
    expect((await deletionWarning.record(uid)).deletesAt).toBe(later);
  });

  it("warns again once a warning is two weeks past its date", async function () {
    const dueAt = now + 2 * DAY;

    await deletionWarning.send(user, dueAt, now);

    const deleteAfter = now + 7 * DAY;
    const stale = deleteAfter + deletionWarning.STALE_MS + DAY;

    expect(await deletionWarning.allowsDeletion(uid, dueAt, stale)).toBe(false);
    expect(await deletionWarning.send(user, dueAt, stale)).toBe(true);
    expect((await deletionWarning.record(uid)).deleteAfter).toBe(
      stale + 7 * DAY
    );
  });

  it("leaves no record and releases its claim when the email fails", async function () {
    email.DELETION_WARNING.and.callFake(async function () {
      throw new Error("Mailgun is down");
    });

    await expectAsync(
      deletionWarning.send(user, now + DAY, now)
    ).toBeRejected();

    expect(await deletionWarning.record(uid)).toBeNull();
    expect(
      await deletionWarning.allowsDeletion(uid, now + DAY, now + 30 * DAY)
    ).toBe(false);
    expect(await client.exists(key.deletionWarningClaim(uid))).toBe(0);

    email.DELETION_WARNING.and.returnValue(SENT);

    expect(await deletionWarning.send(user, now + DAY, now)).toBe(true);
  });

  it("records nothing when the email module skipped the send", async function () {
    // As without Mailgun, or in development: it resolves with no message id
    email.DELETION_WARNING.and.returnValue(Promise.resolve([undefined]));

    await expectAsync(
      deletionWarning.send(user, now + DAY, now)
    ).toBeRejected();

    expect(await deletionWarning.record(uid)).toBeNull();
    expect(await client.exists(key.deletionWarningClaim(uid))).toBe(0);
  });

  it("treats an unreadable record as no warning", async function () {
    await client.set(key.deletionWarning(uid), "not json");

    expect(await deletionWarning.allowsDeletion(uid, now, now + 30 * DAY)).toBe(
      false
    );
  });

  it("gives the date the warning gave as the deletion date", async function () {
    // Overdue since two months and a day ago, so due yesterday, and warned
    // today: deleted a week from now. Before the warning, the soonest it
    // could be: warned on the next run, then a week.
    const startedAt = now - 61 * DAY;
    const dueAt = startedAt + 60 * DAY;

    expect(
      (await deletionDates.overdueFor(user, startedAt, now)).deletion
    ).toBe(prettyDate(now + 8 * DAY));

    await deletionWarning.send(user, dueAt, now);

    expect(
      (await deletionDates.overdueFor(user, startedAt, now)).deletion
    ).toBe(prettyDate(now + 7 * DAY));
  });
});
