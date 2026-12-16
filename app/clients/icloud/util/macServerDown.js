const client = require("../../../models/client");
const clfdate = require("../../../helper/clfdate");

// Set by monitorMacServerStats when the macserver fails its minute check (the
// "iCloud server down" email) and cleared when it answers again. While it is
// set, walking a blog only times out against the macserver and reports errors
// the outage email already covers.
const KEY = "icloud:macserver-stats:notified:icloud_server_down";

// A Redis error counts as up: the check then runs as it always did
module.exports = async () => {
  try {
    return (await client.exists(KEY)) === 1;
  } catch (error) {
    console.error(
      clfdate(),
      "Could not read whether the macserver is down",
      error
    );
    return false;
  }
};

module.exports.KEY = KEY;
