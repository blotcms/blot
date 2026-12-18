// Each subscriber has one random token that never expires, so the link
// in every newsletter (and its List-Unsubscribe header) can cancel the
// subscription without asking for the address or sending an email first.
// The token is the only thing in the link: no address reaches a URL.
const crypto = require("crypto");
const path = require("path");
const fs = require("fs-extra");
const moment = require("moment");
const config = require("../config");
const client = require("../models/client");
const Email = require("../helper/email");
const astro = require("./astro");

const LIST = "newsletter:list";
// address → token and token → address
const TOKENS = "newsletter:tokens";
const EMAILS = "newsletter:token-emails";

async function tokenFor(email) {
  const existing = await client.hGet(TOKENS, email);
  if (existing) return existing;

  const token = crypto.randomBytes(16).toString("hex");

  // Two sends at once for one address keep whichever token won
  if (!(await client.hSetNX(TOKENS, email, token)))
    return client.hGet(TOKENS, email);

  await client.hSet(EMAILS, token, email);
  return token;
}

async function unsubscribeLink(email) {
  return (
    "https://" + config.host + "/updates/cancel/" + (await tokenFor(email))
  );
}

function emailFor(token) {
  return client.hGet(EMAILS, token);
}

// Removes the address from the list and forgets its token. Resolves true
// when the address was subscribed.
async function unsubscribe(email) {
  const token = await client.hGet(TOKENS, email);
  const multi = client.multi().sRem(LIST, email).hDel(TOKENS, email);
  if (token) multi.hDel(EMAILS, token);
  const [removed] = await multi.exec();
  return removed > 0;
}

// Sending. Each issue is a file named YYYY-N-SEASON.txt in FOLDER, and the
// addresses it has gone to are kept in the set sentKey(letter).
const FOLDER = path.join(__dirname, "../helper/email/newsletters");
const SEASONS = ["spring", "summer", "autumn", "winter"];

// The issue the scheduler sends on its solstice or equinox, set by hand with
// `node scripts/email/newsletter <letter> --schedule`
const SCHEDULED = "newsletter:scheduled";

const sentKey = (letter) => "newsletter:letter:" + letter;
const day = (date) => moment(date).format("YYYY-MM-DD");

// The solstices and equinoxes from date's day onwards, as { letter, date }.
// astro() is accurate to the day, so that is all this compares.
function upcoming(date) {
  const year = moment(date).year();
  return [year, year + 1]
    .flatMap((y) =>
      astro(y).map(({ season, date }) => ({
        letter: y + "-" + (SEASONS.indexOf(season) + 1) + "-" + season + ".txt",
        date,
      }))
    )
    .filter((issue) => day(issue.date) >= day(date));
}

// The issue for date's solstice or equinox, or undefined on any other day
function letterFor(date) {
  const [next] = upcoming(date);
  return day(next.date) === day(date) ? next.letter : undefined;
}

// The issue for the next solstice or equinox, today's included
function nextLetter(date = new Date()) {
  return upcoming(date)[0];
}

// The hour (UTC) the scheduler sends at
const HOUR = 16;

// A bare issue name, so the file and its sent set always agree
const NAME = /^\d{4}-[1-4]-(spring|summer|autumn|winter)\.txt$/;

// Mailgun is probably down after this many failures in a row, so the run
// stops rather than fail on every remaining address
const MAX_FAILURES_IN_A_ROW = 10;

// Sends letter to every subscriber it has not gone to yet and resolves to
// { sent, failed }, failed listing { email, error }. An address is added to
// the letter's set before its email goes out and only one caller can add it,
// so runs that overlap (a manual run and the scheduler, or a run restarted
// after a deploy) never email anyone twice.
//
// A failed address doesn't stop the run, and stays in the set: Mailgun may
// have taken the email before failing (mailgun.js reports a dropped
// connection as a 400, like a refusal), so it is listed for the maintainer
// to check and resend by hand rather than retried. MAX_FAILURES_IN_A_ROW
// failures in a row stop the run with an error carrying { sent, failed }.
// A process killed mid-send leaves that one address claimed and unlisted.
async function send(letter, { preview = false } = {}) {
  if (!NAME.test(letter)) throw new Error("Not an issue name: " + letter);
  const file = path.join(FOLDER, letter);
  if (!(await fs.pathExists(file))) throw new Error("No newsletter " + letter);

  const emails = preview
    ? ["example@example.com"]
    : await client.sMembers(LIST);
  const failed = [];
  let sent = 0;
  let inARow = 0;

  for (const email of emails) {
    if (!preview && (await client.sIsMember(sentKey(letter), email))) continue;

    // Made before the claim, so a failure here (Redis) leaves the address
    // for the next run. A preview gets a dummy link, so it stores no token.
    const unsubscribe = preview
      ? "https://" + config.host + "/updates/cancel/preview"
      : await unsubscribeLink(email);

    if (!preview && !(await client.sAdd(sentKey(letter), email))) continue;

    try {
      await Email.send({ email, unsubscribe }, file, email);
      sent++;
      inARow = 0;
    } catch (err) {
      failed.push({ email, error: err.message });

      if (++inARow >= MAX_FAILURES_IN_A_ROW)
        throw Object.assign(
          new Error(
            "Stopped after " +
              inARow +
              " failed sends in a row, the last to " +
              email +
              ": " +
              err.message +
              " (" +
              sent +
              " sent before)",
            { cause: err }
          ),
          { sent, failed }
        );
    }
  }

  return { sent, failed };
}

// Run daily by the scheduler. Sends today's issue only when it was scheduled,
// then clears the schedule and emails the maintainer the count and any
// failed addresses, or the error when it couldn't send at all (including a
// scheduled issue whose file is missing). Resolves to { letter, sent,
// failed } when it sent, undefined otherwise.
async function sendScheduled(now = new Date()) {
  const letter = letterFor(now);
  if (!letter || (await client.get(SCHEDULED)) !== letter) return;

  let result;
  try {
    result = await send(letter);
  } catch (err) {
    await Email.NEWSLETTER_SENT(null, {
      letter,
      error: err.message,
      sent: err.sent || 0,
      failed: err.failed || [],
    });
    throw err;
  }

  await client.del(SCHEDULED);
  await Email.NEWSLETTER_SENT(null, { letter, ...result });
  return { letter, ...result };
}

module.exports = {
  LIST,
  SCHEDULED,
  FOLDER,
  HOUR,
  unsubscribeLink,
  emailFor,
  unsubscribe,
  letterFor,
  nextLetter,
  send,
  sendScheduled,
};
