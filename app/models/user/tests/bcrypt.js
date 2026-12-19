const bcryptjs = require("bcryptjs");
const bcrypt = require("../bcrypt");

describe("user bcrypt worker", function () {
  it("makes hashes bcryptjs accepts", async function () {
    const hash = await bcrypt.hash("correct horse", 4);

    expect(await bcryptjs.compare("correct horse", hash)).toBe(true);
  });

  it("accepts hashes bcryptjs made", async function () {
    const hash = await bcryptjs.hash("battery staple", 4);

    expect(await bcrypt.compare("battery staple", hash)).toBe(true);
    expect(await bcrypt.compare("wrong", hash)).toBe(false);
  });

  it("answers concurrent compares in the right order", async function () {
    const a = await bcryptjs.hash("a", 4);
    const b = await bcryptjs.hash("b", 4);

    const results = await Promise.all([
      bcrypt.compare("a", a),
      bcrypt.compare("a", b),
      bcrypt.compare("b", b),
      bcrypt.compare("b", a),
    ]);

    expect(results).toEqual([true, false, true, false]);
  });

  it("keeps the event loop free while it hashes", async function () {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);

    await bcrypt.hash("slow", 12);
    clearInterval(timer);

    expect(ticks).toBeGreaterThan(10);
  });

  it("rejects when bcryptjs throws", async function () {
    await expectAsync(bcrypt.compare("x", 42)).toBeRejected();
  });
});
