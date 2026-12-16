const screenshot = require("../index.js");
const fs = require("fs-extra");
const hashFile = require("helper/hashFile");
const fixture = require("./fixture");

// The slow screenshot specs (about 30s of Chromium); nightly only, see
// scripts/tests/ci/nightly.json. index.js is the smoke check run on every change.
describe("screenshot plugin (slow)", function () {
  const { site, path, expectedPath, state, streams } = fixture();

  it("screenshots a page that keeps the preview reload stream open", async function () {
    const expectedHash = await hashFile(expectedPath);
    await screenshot(`${site}/with-preview-reload`, path);
    expect(fs.existsSync(path)).toBe(true);
    const hash = await hashFile(path);
    expect(hash).toBe(expectedHash);
    expect(state.previewReloadRequests).toBe(0);
    expect(streams.size).toBe(0);
    fs.unlinkSync(path);
  });

  it("screenshots a page whose network never goes idle without retrying", async function () {
    const started = Date.now();
    await screenshot(`${site}/never-idle`, path);
    // RENDER_GRACE (8s) plus overhead, rather than three timed-out attempts
    expect(Date.now() - started).toBeLessThan(15 * 1000);
    expect(fs.existsSync(path)).toBe(true);
    expect(state.neverIdlePageRequests).toBe(1);
    fs.unlinkSync(path);
  });

  it("screenshots a page whose load event never fires", async function () {
    const started = Date.now();
    await screenshot(`${site}/never-loads`, path);
    expect(Date.now() - started).toBeLessThan(15 * 1000);
    expect(fs.existsSync(path)).toBe(true);
    fs.unlinkSync(path);
  });

  it("handles browser restarts smoothly", async function () {
    const requests = 10; // Reduced number of requests for stability

    // 10 requests at 800ms still run well past the restart at 2s
    screenshot.configure({ minTime: 800 });
    const paths = Array.from(
      { length: requests },
      (_, i) => `${__dirname}/data/screenshot_${i}.png`
    );

    console.log(`Starting restart with ${requests} requests`);
    console.log(paths);

    setTimeout(() => {
      // Wait 2 seconds to ensure some requests have started
      screenshot.restart();
    }, 2000);

    // Issue screenshot requests in parallel and await all to finish
    // this should take ~8 seconds
    await Promise.all(paths.map((p) => screenshot(site, p)));

    // Cleanup
    for (const p of paths) {
      if (fs.existsSync(p)) {
        const expectedHash = await hashFile(expectedPath);
        const hash = await hashFile(p);
        if (hash !== expectedHash) {
          throw new Error(
            `Screenshot at ${p} does not match expected hash, please check the file.`
          );
        }
        fs.unlinkSync(p);
      }
    }
  });

  it("respects rate limiting", async function () {
    const requests = 10;

    // Pacing stays comfortably above the 500ms average asserted below
    screenshot.configure({ minTime: 800 });
    const paths = Array.from(
      { length: requests },
      (_, i) => `${__dirname}/data/screenshot_${i}.png`
    );

    console.log(`Starting rate limiting test with ${requests} requests`);
    console.log(paths);

    // Execute requests in parallel and await all to finish
    await Promise.all(paths.map((p) => screenshot(site, p)));

    // Log the requests and their corresponding times
    console.log(
      state.requestTimes.map((t, i) => `Request ${i + 1}: ${t}`).join("\n")
    );

    // Check time differences between requests
    const timeDiffs = [];
    for (let i = 1; i < state.requestTimes.length; i++) {
      timeDiffs.push(state.requestTimes[i] - state.requestTimes[i - 1]);
    }

    // log the time differences, e.g. 'Diff between req 1 and 2: 1000ms'
    console.log(
      timeDiffs
        .map((diff, i) => `Diff between req ${i + 1} and ${i + 2}: ${diff}ms`)
        .join("\n")
    );

    // calculate the average time difference
    const averageDiff = timeDiffs.reduce((a, b) => a + b) / timeDiffs.length;

    // verify the average time difference is greater than 500ms
    expect(averageDiff).toBeGreaterThan(500);

    // Cleanup
    for (const p of paths) {
      if (fs.existsSync(p)) {
        const expectedHash = await hashFile(expectedPath);
        const hash = await hashFile(p);
        if (hash !== expectedHash) {
          throw new Error(
            `Screenshot at ${p} does not match expected hash, please check the file.`
          );
        }
        fs.unlinkSync(p);
      }
    }
  });
});
