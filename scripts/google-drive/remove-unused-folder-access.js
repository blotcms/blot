// One-time backfill: takes Blot's service accounts off Google Drive folders
// no site uses any more. Before #3148 a disconnect deleted Blot's records of
// the folder but left the service account shared on it as an Editor. Those
// records are gone, so this starts from Drive: each service account lists the
// folders shared with it, and a folder no account names is unused. That also
// takes folders shared for a setup that was abandoned or picked another
// folder.
//
// A folder is kept when:
// - any account names it, on any service account
// - it sits inside a folder an account names (its parents lead there)
// - it was shared with the service account in the last week, or by an email
//   whose account has no folder yet: a setup may be about to claim it
//
// The accounts are read again at most a minute before each folder's access
// is removed (serviceAccount/removeFolderAccess.js, the same call disconnect
// makes). Drive refuses for a folder whose access comes from a shared drive or
// a shared parent; those are counted as failed and left. Nothing in the
// folders, and nothing in any blog's folder, is touched. A run that stops part
// way is finished by running it again: a folder whose access was removed is
// no longer listed.
//
// Fetches from Drive, so run it in a unit, not the script runner:
//   node scripts/google-drive/remove-unused-folder-access.js           # dry run
//   node scripts/google-drive/remove-unused-folder-access.js --apply
const apply = process.argv.slice(2).includes("--apply");

const config = require("config");
const client = require("models/client");
const database = require("clients/google-drive/database");
const PREFIX = require("clients/google-drive/database/prefix");
const createDriveClient = require("clients/google-drive/serviceAccount/createDriveClient");
const removeFolderAccess = require("clients/google-drive/serviceAccount/removeFolderAccess");

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const ACCOUNTS_TTL_MS = 60 * 1000;
const FOLDER = "application/vnd.google-apps.folder";

// Every account, read from the set of accounts and from the account hashes
// themselves, so an account missing from the set still counts
async function accounts() {
  const ids = new Set(await database.blog.list());
  let cursor = "0";
  do {
    const res = await client.scan(cursor, {
      MATCH: `${PREFIX}blogs:*`,
      COUNT: 1000,
    });
    cursor = String(res.cursor);
    for (const key of res.keys) ids.add(key.slice(`${PREFIX}blogs:`.length));
  } while (cursor !== "0");

  const named = new Set();
  const settingUp = new Set();
  for (const blogID of ids) {
    const type = await client.type(`${PREFIX}blogs:${blogID}`);
    if (type === "none") continue;
    if (type !== "hash") {
      console.log(`Skipping account ${blogID}: type ${type}, expected hash`);
      continue;
    }
    const account = await database.blog.get(blogID);
    if (account?.folderId) named.add(String(account.folderId));
    else if (account?.email) settingUp.add(account.email);
  }
  return { named, settingUp };
}

async function sharedFolders(drive) {
  const folders = [];
  let pageToken;
  do {
    const { data } = await drive.files.list({
      pageSize: 1000,
      pageToken,
      q: `trashed = false and sharedWithMe = true and mimeType = '${FOLDER}'`,
      fields:
        "nextPageToken, files(id, parents, sharedWithMeTime, owners(emailAddress), sharingUser(emailAddress))",
    });
    folders.push(...(data.files || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return folders;
}

// Whether one of the folder's ancestors that the service account can see is a
// folder an account names. A folder shared on its own has no parent the
// service account can see, so this usually stops at once.
async function insideNamed(drive, folder, named) {
  const seen = new Set();
  let parents = folder.parents || [];
  while (parents.length) {
    const next = [];
    for (const id of parents) {
      if (named.has(id)) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        const { data } = await drive.files.get({
          fileId: id,
          fields: "parents",
          supportsAllDrives: true,
        });
        next.push(...(data.parents || []));
      } catch (err) {
        // Not visible to the service account: the chain ends here
      }
    }
    parents = next;
  }
  return false;
}

function emails(folder) {
  return [
    folder.sharingUser?.emailAddress,
    ...(folder.owners || []).map((owner) => owner.emailAddress),
  ].filter(Boolean);
}

// The accounts, read again once they are a minute old
let cached;
async function freshAccounts() {
  if (!cached || Date.now() - cached.at > ACCOUNTS_TTL_MS)
    cached = { at: Date.now(), ...(await accounts()) };
  return cached;
}

async function main() {
  const serviceAccounts = config.google_drive.service_accounts || [];
  const totals = { shared: 0, used: 0, recent: 0, unused: 0 };
  const results = { removed: 0, gone: 0, failed: 0 };

  for (const { client_id: serviceAccountId } of serviceAccounts) {
    const drive = await createDriveClient(serviceAccountId);
    const folders = await sharedFolders(drive);
    const counts = { shared: folders.length, used: 0, recent: 0, unused: 0 };

    for (const folder of folders) {
      const { named, settingUp } = await freshAccounts();
      if (named.has(folder.id) || (await insideNamed(drive, folder, named))) {
        counts.used += 1;
        continue;
      }
      const sharedAt = Date.parse(folder.sharedWithMeTime);
      if (
        !(Date.now() - sharedAt > RECENT_MS) ||
        emails(folder).some((email) => settingUp.has(email))
      ) {
        counts.recent += 1;
        continue;
      }
      counts.unused += 1;
      if (!apply) continue;

      const result = await removeFolderAccess({
        folderId: folder.id,
        serviceAccountId,
      });
      results[result] += 1;
    }

    console.log(
      `Service account ${serviceAccountId}: ${counts.shared} folders shared, ${counts.used} in use, ${counts.recent} recent or in setup, ${counts.unused} unused`
    );
    for (const key of Object.keys(totals)) totals[key] += counts[key];
  }

  const pct = (n) =>
    totals.shared ? ((100 * n) / totals.shared).toFixed(1) + "%" : "0%";
  console.log(
    `All service accounts: ${totals.shared} folders shared, ${totals.used} in use (${pct(totals.used)}), ${totals.recent} recent or in setup (${pct(totals.recent)}), ${totals.unused} unused (${pct(totals.unused)})`
  );
  console.log(
    apply
      ? `Removed access to ${results.removed}, already gone ${results.gone}, failed ${results.failed}`
      : "Dry run: nothing changed. Run again with --apply to remove access to the unused folders."
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
