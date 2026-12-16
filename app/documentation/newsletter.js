// Each subscriber has one random token that never expires, so the link
// in every newsletter (and its List-Unsubscribe header) can cancel the
// subscription without asking for the address or sending an email first.
// The token is the only thing in the link: no address reaches a URL.
const crypto = require("crypto");
const config = require("../config");
const client = require("../models/client");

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

module.exports = { LIST, unsubscribeLink, emailFor, unsubscribe };
