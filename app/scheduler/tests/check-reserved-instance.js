describe("scheduler check-reserved-instance", function () {
  const client = require("../../models/client");
  const check = require("../check-reserved-instance");

  const DAY = 24 * 60 * 60 * 1000;
  const EXPIRES = check.EXPIRES;
  const keys = [1, 7, 30].map(
    (t) => "blot:reserved-instance:" + EXPIRES + ":reminded:" + t
  );

  beforeEach(async function () {
    await client.del(keys);
  });

  afterEach(async function () {
    await client.del(keys);
  });

  it("picks the most urgent threshold reached", function () {
    const at = (days) => check.thresholdFor(EXPIRES - days * DAY);

    expect(at(40)).toBe(null);
    expect(at(30.5)).toBe(null);
    expect(at(30)).toBe(30);
    expect(at(8)).toBe(30);
    expect(at(7)).toBe(7);
    expect(at(2)).toBe(7);
    expect(at(0.5)).toBe(1);
    expect(at(0)).toBe(null);
    expect(at(-3)).toBe(null);
  });

  it("sends each reminder once, and retries a failed send", async function () {
    const sent = [];
    const sendEmail = async (view) => sent.push(view.daysLeft);
    const now = EXPIRES - 6.5 * DAY;

    await expectAsync(
      check({ now, sendEmail: () => Promise.reject(new Error("down")) })
    ).toBeRejected();

    expect(await check({ now, sendEmail })).toBe(true);
    expect(await check({ now: now + DAY, sendEmail })).toBe(false);
    expect(await check({ now: EXPIRES - 0.5 * DAY, sendEmail })).toBe(true);
    expect(sent).toEqual([7, 1]);
  });
});
