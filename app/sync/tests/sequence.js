describe("sync/update/sequence", function () {
  var Sequence = require("../update/sequence");

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Runs n tickets which each do serial work, a build of ms(i), then serial
  // work, recording what happened
  async function runAll(seq, n, ms) {
    var log = [];
    var serial = 0;
    var overlaps = 0;
    var building = 0;
    var peak = 0;

    function inSerial(label) {
      serial++;
      if (serial > 1) overlaps++;
      log.push(label);
    }

    await Promise.all(
      Array.from({ length: n }, (_, i) =>
        seq.run(async (turn) => {
          inSerial("pre" + i);
          await sleep(1);
          serial--;

          var built = await turn.outside(async () => {
            building++;
            peak = Math.max(peak, building);
            await sleep(ms(i));
            building--;
            return "built" + i;
          });

          inSerial("post" + i + ":" + built);
          await sleep(1);
          serial--;
        })
      )
    );

    return { log, overlaps, peak };
  }

  it("never overlaps serial sections and runs the code after a build in ticket order", async function () {
    var seq = Sequence({ max: 4 });
    // The first files take longest, so they finish last
    var { log, overlaps } = await runAll(seq, 6, (i) => 30 - i * 4);

    expect(overlaps).toBe(0);

    var posts = log.filter((l) => l.startsWith("post"));
    expect(posts).toEqual(
      [0, 1, 2, 3, 4, 5].map((i) => "post" + i + ":built" + i)
    );

    var pres = log.filter((l) => l.startsWith("pre"));
    expect(pres).toEqual([0, 1, 2, 3, 4, 5].map((i) => "pre" + i));
  });

  it("builds several at once, up to max", async function () {
    var { peak } = await runAll(Sequence({ max: 3 }), 8, () => 20);
    expect(peak).toBe(3);

    var one = await runAll(Sequence({ max: 1 }), 4, () => 5);
    expect(one.peak).toBe(1);
  });

  it("runs a build alone when asked, and holds others back", async function () {
    var seq = Sequence({ max: 4 });
    var events = [];
    var building = 0;

    await Promise.all(
      [0, 1, 2, 3].map((i) =>
        seq.run((turn) =>
          turn.outside(
            async () => {
              building++;
              events.push(i + ":start:" + building);
              await sleep(15);
              building--;
              events.push(i + ":end");
            },
            { alone: i === 2 }
          )
        )
      )
    );

    // 2 starts only once 0 and 1 are done, with nothing else running, and 3
    // waits for it
    expect(events.indexOf("2:start:1")).toBeGreaterThan(
      events.indexOf("0:end")
    );
    expect(events.indexOf("2:start:1")).toBeGreaterThan(
      events.indexOf("1:end")
    );
    expect(events.indexOf("3:start:1")).toBeGreaterThan(
      events.indexOf("2:end")
    );
  });

  it("rethrows a build's error in its own turn and carries on", async function () {
    var seq = Sequence({ max: 2 });
    var order = [];

    var results = await Promise.all(
      [0, 1, 2].map((i) =>
        seq
          .run(async (turn) => {
            try {
              await turn.outside(async () => {
                await sleep(i === 0 ? 20 : 1);
                if (i === 1) throw new Error("boom");
              });
            } finally {
              order.push(i);
            }
            return i;
          })
          .catch((err) => err.message)
      )
    );

    expect(results).toEqual([0, "boom", 2]);
    expect(order).toEqual([0, 1, 2]);

    // The mutex and slots were released
    expect(await seq.run((turn) => turn.outside(async () => "ok"))).toBe("ok");
  });

  it("releases everything when serial code throws", async function () {
    var seq = Sequence({ max: 1 });

    var failed = await seq
      .run(async () => {
        throw new Error("early");
      })
      .catch((err) => err.message);

    expect(failed).toBe("early");

    var failedAfter = await seq
      .run(async (turn) => {
        await turn.outside(async () => {});
        throw new Error("late");
      })
      .catch((err) => err.message);

    expect(failedAfter).toBe("late");
    expect(await seq.run((turn) => turn.outside(async () => 1))).toBe(1);
  });

  it("allows several builds in one turn", async function () {
    var seq = Sequence({ max: 2 });
    var seen = [];

    await Promise.all(
      [0, 1, 2].map((i) =>
        seq.run(async (turn) => {
          var a = await turn.outside(async () => {
            await sleep(5);
            return i + "a";
          });
          var b = await turn.outside(async () => i + "b");
          seen.push(a + b);
        })
      )
    );

    expect(seen).toEqual(["0a0b", "1a1b", "2a2b"]);
  });

  it("says when a build started before every earlier ticket finished", async function () {
    var seq = Sequence({ max: 4 });
    var turns = [];

    await Promise.all(
      [30, 1].map((ms) =>
        seq.run(async (turn) => {
          turns.push(turn);
          await turn.outside(() => sleep(ms));
        })
      )
    );

    // The first had nothing before it; the second built while the first did
    expect(turns[0].overlapped).toBe(false);
    expect(turns[1].overlapped).toBe(true);

    var alone = Sequence({ max: 4 });
    var later;
    await alone.run((turn) => turn.outside(() => sleep(1)));
    await alone.run(async (turn) => {
      later = turn;
      await turn.outside(() => sleep(1));
    });

    expect(later.overlapped).toBe(false);
  });

  it("says when another ticket's serial code ran during a build", async function () {
    var seq = Sequence({ max: 4 });
    var first;

    await Promise.all([
      seq.run(async (turn) => {
        first = turn;
        await turn.outside(() => sleep(30));
      }),
      // A later ticket with no build (a drop) finishes while the first builds
      seq.run(() => sleep(1)),
    ]);

    expect(first.overlapped).toBe(true);
  });
});
