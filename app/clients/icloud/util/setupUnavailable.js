const client = require("../../../models/client");
const clfdate = require("../../../helper/clfdate");
const macServerDown = require("./macServerDown");

// Set by monitorMacServerStats while the macserver reports it can't run
// AppleScript (the ICLOUD_MACSERVER_APPLESCRIPT email) and cleared when the
// check passes. Every setup fails meanwhile, so the page says so.
const KEY = "icloud:macserver-stats:notified:icloud_apple_events";

// Read from Redis, so the container that serves the page agrees with the one
// that ran the check. A Redis error, or a macserver that is down (the marker
// may be old then, and its state unknown), counts as available: setup is
// offered as it always was.
module.exports = async () => {
  try {
    if ((await client.exists(KEY)) !== 1) return false;
    return !(await macServerDown());
  } catch (error) {
    console.error(
      clfdate(),
      "Could not read whether setup is available",
      error
    );
    return false;
  }
};

module.exports.KEY = KEY;
