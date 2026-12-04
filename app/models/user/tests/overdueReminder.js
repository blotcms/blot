var client = require("models/client");
var email = require("helper/email");
var key = require("../key");
var overdueSince = require("../overdueSince");
var overdueReminder = require("../overdueReminder");
var prettyDate = require("helper/prettyDate");

describe("user overdueReminder", function () {
  var uid = "user_overdue_reminder_test";
  var DAY = 24 * 60 * 60 * 1000;
  var now = Date.now();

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
    overdueSince.firstOpenInvoice.and.returnValue(
      Promise.resolve({
        id: "in_1",
        created: Math.floor((now - days * DAY) / 1000),
      })
    );
  }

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

    for (var account of [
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

  it("releases the claim when the send fails, so the next run retries", async function () {
    failed(8);
    email.OVERDUE_REMINDER.and.callFake(async () => {
      throw new Error("mailgun");
    });

    await expectAsync(overdueReminder.send(user(), now)).toBeRejected();
    expect(await client.get(key.overdueReminderEmail(uid, "in_1"))).toBe(null);
  });
});
