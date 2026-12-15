// Where a site's setup has got to, for the site's GitHub page
// (views/index.html), from its record:
//
// - none: no repository chosen yet
// - choosing: both sides have files and the person is being asked which to
//   keep (/transfer)
// - copying: the first transfer is running
// - failed: it failed (transfer.js saves error SETUP_FAILED), or it has been
//   running for so long that its process must have died. A restart doesn't
//   resume a transfer, so Try again starts it afresh.
// - complete: connected
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

function setupState(record, now = Date.now()) {
  let stage;

  if (!record || !record.repo_id) stage = "none";
  else if (record.preparing && record.choosing) stage = "choosing";
  else if (record.error === "SETUP_FAILED") stage = "failed";
  else if (record.preparing && now - record.preparing > STALE_AFTER_MS) {
    stage = "failed";
  } else if (record.preparing) stage = "copying";
  else stage = "complete";

  return {
    stage,
    none: stage === "none",
    choosing: stage === "choosing",
    copying: stage === "copying",
    failed: stage === "failed",
    complete: stage === "complete",
    // The checklist shows while the setup runs or has failed
    steps: stage === "copying" || stage === "failed",
  };
}

module.exports = setupState;
module.exports.STALE_AFTER_MS = STALE_AFTER_MS;
