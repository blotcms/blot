// Runs bcryptjs off the main thread (see index.js)
const { parentPort } = require("worker_threads");
const bcrypt = require("bcryptjs");

parentPort.on("message", async ({ id, op, args }) => {
  try {
    const result = await bcrypt[op](...args);
    parentPort.postMessage({ id, result });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
