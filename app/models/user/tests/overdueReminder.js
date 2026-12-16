const client = require("../../client");
const email = require("../../../helper/email");
const key = require("../key");
const overdueSince = require("../overdueSince");
const overdueReminder = require("../overdueReminder");
const prettyDate = require("../../../helper/prettyDate");

describe("user overdueReminder", function () {
  const uid = "user_overdue_reminder_test";
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  function user(extra, subscription) {
    return Object.assign(
      {
        uid: uid,
        isDisabled: false,
        blogs: ["blog_1"],
        subscription: Object.assign(
          { id: "sub_1", status: "past_due" },
          subscription
        ),
      },
      extra
    );
  }

  // The renewal that first failed, this many days ago
  function failed(days) {
    const at = Math.floor((now - days * DAY) / 1000);
    overdueSince.firstOpenInvoice.and.returnValue(
      Promise.resolve({ id: "in_1", created: at, overdueAt: at })
    );
  }

  // overdueFor's result for an account overdue on in_1
  const overdue = { overdue: true, phase: "deletion_flow", invoiceId: "in_1" };

  beforeEach(async function () {
    await client.del(key.overdueReminderEmail(uid, "in_1"));
    spyOn(overdueSince, "firstOpenInvoice");
    spyOn(email, "OVERDUE_REMINDER").and.returnValue(Promise.resolve());
  });

  afterEach(async function () {
    await client.del(key.overdueReminderEmail(uid, "in_1"));
  });

  it("reminds a customer a week after their renewal failed", async function () {
    failed(8);

    expect(await overdueReminder.send(user(), now)).toBe(true);
    expect(overdueSince.firstOpenInvoice).toHaveBeenCalledWith("sub_1");
    expect(email.OVERDUE_REMINDER).toHaveBeenCalledWith(uid, {
      sites: "your site",
      dates: {
        closes: prettyDate(now - 8 * DAY + 30 * DAY),
        deletion: prettyDate(now - 8 * DAY + 60 * DAY),
      },
    });
  });

  it("sends it once per failed renewal", async function () {
    failed(8);

    await overdueReminder.send(user(), now);
    await overdueReminder.send(user({}, { status: "unpaid" }), now);

    expect(email.OVERDUE_REMINDER).toHaveBeenCalledTimes(1);
  });

  it("waits a week", async function () {
    failed(6);

    expect(await overdueReminder.send(user(), now)).toBe(false);
    expect(email.OVERDUE_REMINDER).not.toHaveBeenCalled();
  });

  it("counts the customer's sites", async function () {
    failed(8);

    await overdueReminder.send(user({ blogs: ["a", "b"] }), now);
    await client.del(key.overdueReminderEmail(uid, "in_1"));
    await overdueReminder.send(user({ blogs: [] }), now);

    expect(email.OVERDUE_REMINDER.calls.argsFor(0)[1].sites).toEqual(
      "your sites"
    );
    expect(email.OVERDUE_REMINDER.calls.argsFor(1)[1].sites).toBeNull();
  });

  it("leaves paying, paused, cancelling and closed accounts alone", async function () {
    failed(8);

    for (const account of [
      user({}, { status: "active" }),
      user({}, { pause_collection: { behavior: "void" } }),
      user({}, { cancel_at_period_end: true }),
      user({ isDisabled: true }),
      user({ subscription: {} }),
    ]) {
      expect(await overdueReminder.send(account, now)).toBe(false);
    }

    expect(email.OVERDUE_REMINDER).not.toHaveBeenCalled();
    expect(overdueSince.firstOpenInvoice).not.toHaveBeenCalled();
  });

  it("gives a long-overdue account a week's notice of its closure", async function () {
    failed(300);

    await overdueReminder.send(user(), now);

    const dates = email.OVERDUE_REMINDER.calls.argsFor(0)[1].dates;
    expect(dates.closes).toBe(prettyDate(now + 7 * DAY));
    expect(dates.deletion).toBe(prettyDate(now + 15 * DAY));
  });

  it("allows the closure only a week after the reminder", async function () {
    failed(300);

    expect(await overdueReminder.allowsClosure(user(), overdue, now)).toBe(
      false
    );

    await overdueReminder.send(user(), now);

    expect(await overdueReminder.sentAt(uid, "in_1", now + DAY)).toBe(now);
    expect(
      await overdueReminder.allowsClosure(user(), overdue, now + 6 * DAY)
    ).toBe(false);
    expect(
      await overdueReminder.allowsClosure(user(), overdue, now + 7 * DAY)
    ).toBe(true);
  });

  it("dates a reminder sent before the claim held its time from its expiry", async function () {
    await client.set(key.overdueReminderEmail(uid, "in_1"), "1", {
      EX: 90 * 24 * 60 * 60 - 3 * 24 * 60 * 60,
    });

    const sent = await overdueReminder.sentAt(uid, "in_1", now);

    expect(Math.abs(sent - (now - 3 * DAY))).toBeLessThan(5000);
    expect(await overdueReminder.allowsClosure(user(), overdue, now)).toBe(
      false
    );
  });

  it("lets an account whose customer cancelled close on its schedule", async function () {
    expect(
      await overdueReminder.allowsClosure(
        user({}, { cancel_at_period_end: true }),
        overdue,
        now
      )
    ).toBe(true);
  });

  it("lets an account with no open invoice close on its schedule", async function () {
    expect(
      await overdueReminder.allowsClosure(
        user(),
        { overdue: true, phase: "deletion_flow" },
        now
      )
    ).toBe(true);
  });

  it("releases the claim when the send fails, so the next run retries", async function () {
    failed(8);
    email.OVERDUE_REMINDER.and.callFake(async () => {
      throw new Error("mailgun");
    });

    await expectAsync(overdueReminder.send(user(), now)).toBeRejected();
    expect(await client.get(key.overdueReminderEmail(uid, "in_1"))).toBe(null);
  });
});
