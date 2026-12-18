const clfdate = require("../../../helper/clfdate");
const crypto = require("crypto");
const express = require("express");
const site = new express.Router();

const database = require("../database");
const followUps = require("../sync/followUps");
const isDisabled = require("../util/isDisabled");

// Google calls this (changes.watch, set up in serviceAccount/watchChanges.js)
// when anything the service account can see changes. The notification says
// nothing about what changed, so every blog on the account is synced: each
// sync walks its folder without the folder lock and takes the lock only if
// something differs (sync/index.js, #2847).
//
// The webhook is one change source of several, because on its own it is
// neither fast enough nor complete (trials on drivetest, 20 Nov 2026):
// - It usually arrives within 0.5s of Google's change time, but often enough
//   4-13s late: an append went live 12.8s after the change instead of about
//   3s. serviceAccount/readChanges.js reads changes.list every second, which
//   listed every change 0.3-1.1s after its change time, and syncs just the
//   directories that changed.
// - It can arrive a moment before changes.list has the change, so the walk it
//   starts finds nothing yet. changes.list then catches it.
// - Edits to a Google Doc open in a browser don't reach Drive's metadata for
//   about 2 minutes, so no webhook comes at all. serviceAccount/hotDocPoller.js
//   polls docs.documents.get for those (live 1.5-2.2s after typing).
// - Drive for desktop records two changes per edit, about 6s apart (the upload,
//   then the local modified time put back), so two webhooks.
// serviceAccount/searchEdits.js (a search for recent edits) and
// pollDriveActivity.js are further sources, and validate.js walks hourly.
//
// Anyone can POST to this address, and the service account's client ID in it
// is no secret, so a notification only counts if it names a changes.watch
// channel watchChanges.js opened for this service account, with the resource
// ID Drive gave it and the secret token it was opened with. Anything else
// gets a 200 too, so Google doesn't retry and the sender learns nothing, but
// syncs nothing.
site
  .route("/webhook/changes.watch/:serviceAccountId")
  .post(async function (req, res, next) {
    const serviceAccountId = req.params.serviceAccountId;

    console.log(
      `${clfdate()} Google Drive client: Received changes.watch webhook for service account ${serviceAccountId}`
    );

    // One Redis read for the channel
    let refused;
    try {
      refused = await whyRefused(req, serviceAccountId);
    } catch (err) {
      return next(err);
    }

    if (refused) {
      console.log(
        `${clfdate()} Google Drive client: Ignored changes.watch webhook for service account ${serviceAccountId}: ${refused}`
      );
      return res.sendStatus(200);
    }

    const blogIDs = [];

    // Look up the blogs before replying so a database failure reaches
    // next(err) and Google redelivers the notification
    try {
      await database.blog.iterateByServiceAccountId(
        serviceAccountId,
        async function (blogID, account) {
          // A disabled blog can't sync; leave it alone
          if (await isDisabled(blogID)) return;
          blogIDs.push(blogID);
        }
      );
    } catch (err) {
      return next(err);
    }

    // Reply before syncing. Waiting for the syncs to finish meant Google hung
    // up (499) before we replied.
    res.sendStatus(200);

    if (!blogIDs.length) {
      console.log(
        `${clfdate()} Google Drive client: No blogs found for service account ${serviceAccountId}`
      );
      return;
    }

    syncBlogs(blogIDs).catch(function (err) {
      console.error(
        `${clfdate()} Google Drive client: Webhook error for service account ${serviceAccountId}:`,
        err.message
      );
    });
  });

// Why the notification's headers don't name a changes.watch channel stored
// for this service account, or null if they do. Never names the token.
// Channels opened before tokens were added have none stored, and are trusted
// on their channel and resource IDs until watchChanges.js replaces them at
// its next run (every ten minutes). TODO: drop that once they are gone.
async function whyRefused(req, serviceAccountId) {
  const headers = req.headers || {};
  const channelId = headers["x-goog-channel-id"];
  const resourceId = headers["x-goog-resource-id"];
  if (!channelId || !resourceId) return "missing channel headers";

  const channel = await database.channel.get(channelId);
  if (!channel) return `unknown channel ${channelId}`;
  if (channel.type !== "changes.watch")
    return `channel ${channelId} is a ${channel.type} channel`;
  if (channel.serviceAccountId !== serviceAccountId)
    return `channel ${channelId} belongs to another service account`;
  if (channel.resourceId !== resourceId)
    return `resource ID does not match channel ${channelId}`;
  if (!channel.token) return null;
  if (!sameSecret(channel.token, headers["x-goog-channel-token"]))
    return `missing or wrong token for channel ${channelId}`;
  return null;
}

function sameSecret(expected, given) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function syncBlogs(blogIDs) {
  // sync all blogs in parallel but if one errors don't stop the others
  await Promise.all(
    blogIDs.map(async (blogID) => {
      console.log(`${clfdate()} Google Drive client: Syncing blog ${blogID}`);
      try {
        await followUps.run(blogID);
      } catch (e) {
        console.error("Google Drive client:", e.message);
      }
    })
  );
}

module.exports = site;
