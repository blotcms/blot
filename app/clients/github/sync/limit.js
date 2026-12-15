// Two small helpers for a pull's downloads: Limiter runs at most max
// functions at once, in the order given, and Serial runs the functions it is
// given one at a time (writes into the folder race in File.setMany when
// several files go in together, so they are published in turn).

function Limiter(max) {
  let running = 0;
  const waiting = [];

  function next() {
    while (running < max && waiting.length) {
      const { fn, resolve, reject } = waiting.shift();
      running++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(function () {
          running--;
          next();
        });
    }
  }

  return function limit(fn) {
    return new Promise(function (resolve, reject) {
      waiting.push({ fn, resolve, reject });
      next();
    });
  };
}

function Serial() {
  let chain = Promise.resolve();

  return function publish(fn) {
    const run = chain.then(fn);
    chain = run.catch(function () {});
    return run;
  };
}

module.exports = { Limiter, Serial };
