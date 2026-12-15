import exec from "./exec.js";
import clfdate from "./util/clfdate.js";

// Setting up a folder drives Finder and the sharing dialogs with AppleScript
// (routes/setup.js). macOS only lets the macserver do that with two grants,
// Automation (control System Events and Finder) and Accessibility, which it
// keeps per node binary and gives to the pm2 daemon that launched us. After
// a node upgrade the new binary has neither: its prompts wait on the Mac's
// screen and every AppleScript hangs, so every setup fails (2-6 Dec 2026).
//
// So check every few minutes that a short AppleScript answers and that we
// have Accessibility. /stats reports the result and Blot emails the admin
// while it fails (clients/icloud/util/monitorMacServerStats.js). A failing
// check also puts the prompts back on screen, ready to approve over Screen
// Sharing.

const CHECK_EVERY_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;

const script = `
tell application "System Events"
    set trusted to UI elements enabled
    count processes
end tell
tell application "Finder" to count windows
if trusted then return "ok"
return "no accessibility"
`;

// System Events quits itself when idle, and a script that reaches it as it
// quits fails with "Connection is invalid" (-609): every 20-35 minutes on 6
// Dec 2026. So a failure counts only when a second try fails too.
const RETRY_AFTER_MS = 3000;

let failing = null; // { error, since } while the check fails
let lastCheckAt = null;

// The error, or null when the script answered "ok"
const attempt = async () => {
  try {
    const { stdout } = await exec("osascript", ["-e", script], {
      timeout: TIMEOUT_MS,
    });
    const answer = stdout.trim();
    if (answer === "ok") return null;
    return answer === "no accessibility"
      ? "node has no Accessibility permission"
      : `unexpected answer: ${answer}`;
  } catch (err) {
    return err.message;
  }
};

const check = async () => {
  let error = await attempt();
  if (error) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
    error = await attempt();
  }
  lastCheckAt = new Date().toISOString();

  if (!error) {
    if (failing)
      console.log(clfdate(), "AppleScript check passes again", failing);
    failing = null;
    return;
  }

  if (!failing) failing = { error, since: lastCheckAt };
  else failing.error = error;
  console.error(
    clfdate(),
    `AppleScript check failed (since ${failing.since}): ${error}. ` +
      "Setup can't join folders: approve the Automation and Accessibility " +
      "prompts for node over Screen Sharing (see the macserver README)"
  );
};

export const appleEventsStatus = () => ({
  state: failing ? "failing" : "ok",
  error: failing ? failing.error : null,
  since: failing ? failing.since : null,
  last_check_at: lastCheckAt,
});

export default () => {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await check();
    } catch (error) {
      console.error(clfdate(), "AppleScript check error:", error);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
};
