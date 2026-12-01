// Lets a sync build several files at once while everything else it does for a
// file stays in series, in the order the files were handed to update().
//
// Each update() takes a ticket, in the order it is called, and runs inside
// run(). Its code is serial: only one ticket's code runs at a time, and the
// next ticket starts when the one before it reaches its build or ends. The
// build itself runs in turn.outside(), which lets the next tickets start while
// it runs, up to max builds at once. When a build is done, its ticket waits
// until every earlier ticket has finished, then takes its turn again, so what
// follows a build (Entry.set, the menu, the lists) runs one file at a time in
// ticket order, as it did when nothing overlapped.
//
//   const seq = Sequence({ max: 4 });
//   await seq.run(async (turn) => {
//     ...serial work...
//     const built = await turn.outside(() => build(blog, path));
//     ...serial work, after every earlier ticket has finished...
//   });
//
// A ticket's code must never wait for a later ticket, or for another run()
// of the same sequence: it would wait forever. Re-entrant code uses the turn
// it was given.

function Sequence({ max = 4 } = {}) {
  // The mutex: the ticket holding it is the one running serial code
  let held = false;
  const waiting = [];
  // How many times the mutex has been taken, by any ticket, so a build can
  // tell whether other serial code ran while it did (see overlapped)
  let entries = 0;

  function acquire() {
    if (!held) {
      held = true;
      entries++;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiting.push(resolve));
  }

  function release() {
    const next = waiting.shift();
    // Passed on without being freed, so nobody jumps the queue
    if (next) {
      entries++;
      next();
    } else held = false;
  }

  // The slots for work running outside the mutex. First in, first out, so
  // work which must run alone also stops later work from starting.
  let running = 0;
  let aloneRunning = false;
  const queue = [];

  function pump() {
    while (queue.length) {
      const head = queue[0];

      if (aloneRunning) return;
      if (head.alone ? running > 0 : running >= max) return;

      queue.shift();
      running++;
      if (head.alone) aloneRunning = true;
      head.resolve();
    }
  }

  async function slot(alone) {
    await new Promise((resolve) => {
      queue.push({ alone, resolve });
      pump();
    });

    return function free() {
      running--;
      if (alone) aloneRunning = false;
      pump();
    };
  }

  // Resolves once every ticket taken before the last one has finished
  let before = Promise.resolve();

  async function run(fn) {
    const earlier = before;
    let finish;
    const finished = new Promise((resolve) => (finish = resolve));

    // What the next ticket waits for. Finishing never rejects, so neither
    // does this.
    before = earlier.then(() => finished);

    let holding = false;

    const turn = {
      // Set once other tickets' serial code (an earlier file's save, a later
      // file's drop) ran at any time between the start of this turn's work
      // and its return to the mutex: the work may have read what that code
      // changed as it was before, so what it built can't count as built
      // from the new files (see dependents.saved in ./set.js)
      overlapped: false,

      async outside(work, { alone = false } = {}) {
        let result;
        let failure = null;
        let mark = null;

        if (holding) {
          holding = false;
          release();
        }

        try {
          const free = await slot(alone);

          // Another ticket is in its serial code as the work starts
          if (held) turn.overlapped = true;
          mark = entries;

          try {
            result = await work();
          } catch (err) {
            failure = { err };
          } finally {
            free();
          }
        } finally {
          // Whatever happened, the serial code carries on in order, holding
          // the mutex again
          await earlier;
          await acquire();
          holding = true;

          // Taken by anyone but this turn's own return since the work began
          if (mark !== null && entries - mark > 1) turn.overlapped = true;
        }

        if (failure) throw failure.err;
        return result;
      },
    };

    await acquire();
    holding = true;

    try {
      return await fn(turn);
    } finally {
      finish();
      if (holding) {
        holding = false;
        release();
      }
    }
  }

  return { run };
}

module.exports = Sequence;
