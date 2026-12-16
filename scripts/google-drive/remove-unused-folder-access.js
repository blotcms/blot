// One-time backfill: takes Blot's service accounts off Google Drive folders
// no site uses any more. Before #3148 a disconnect deleted Blot's records of
// the folder but left the service account shared on it as an Editor. Those
// records are gone, so this starts from Drive: each service account lists the
// folders shared with it, and a folder nothing on Blot points to is unused.
// That also takes folders shared for a setup that was abandoned or picked
// another folder.
//
// It errs towards keeping access. A folder is kept when:
// - any Drive account names it, on any service account
// - Blot still has a mapping for it (blot:google-drive:<folderId>:folder or
//   :path), which a connected folder always has
// - it sits inside a folder an account names (its parents lead there)
// - it holds a folder an account names on the same service account. Removing
//   it would also take away the access that folder may depend on, and Drive
//   reports every file in it as removed.
// - it was shared with the service account in the last week
// - it was shared by, or is owned by, an email that any Drive account holds,
//   or that belongs to the owner of a site whose sync method is Google Drive.
//   So a customer who still syncs any site with Drive keeps every folder they
//   shared, and a site set to Drive without a Drive account (whose folder
//   can't be told apart from an unused one) is protected through its owner.
// The run stops before removing anything if no account names a folder, which
// would mean the accounts weren't read. It also stops on any Drive error
// other than a 404 while it works out which folders hold or sit inside a
// named folder, since a chain cut short would leave a folder unprotected.
//
// Just before each removal the folder is checked again against freshly read
// accounts and mappings. Removal is the same call disconnect makes
// (serviceAccount/removeFolderAccess.js); afterwards the script checks that
// the service account can no longer see the folder. Drive refuses for a
// folder whose access comes from a shared drive or a shared parent; those are
// counted as failed and left. Nothing in the folders, and nothing in any
// blog's folder, is touched. A run that stops part way is finished by running
// it again: a folder whose access was removed is no longer listed.
//
// Fetches from Drive, so run it in a unit, not the script runner:
//   node scripts/google-drive/remove-unused-folder-access.js
//     Dry run: counts, and the id and share date of each unused folder
//   node scripts/google-drive/remove-unused-folder-access.js --inspect=<id>
//     Everything Blot knows that touches one folder, to check it by hand
//   node scripts/google-drive/remove-unused-folder-access.js --apply --only=<id>,<id>
//     Removes access to just those folders, if they are still unused
//   node scripts/google-drive/remove-unused-folder-access.js --apply --limit=<n>
//   node scripts/google-drive/remove-unused-folder-access.js --apply
const args = process.argv.slice(2);
const flag = (name) => {
  const arg = args.find((arg) => arg.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : null;
};
const apply = args.includes("--apply");
const only = flag("only") ? new Set(flag("only").split(",")) : null;
const limit = flag("limit") ? parseInt(flag("limit"), 10) : Infinity;
const inspect = flag("inspect");

const config = require("../../app/config");
const client = require("../../app/models/client");
const Blog = require("../../app/models/blog");
const User = require("../../app/models/user");
const database = require("../../app/clients/google-drive/database");
const PREFIX = require("../../app/clients/google-drive/database/prefix");
const createDriveClient = require("../../app/clients/google-drive/serviceAccount/createDriveClient");
const removeFolderAccess = require("../../app/clients/google-drive/serviceAccount/removeFolderAccess");

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const ACCOUNTS_TTL_MS = 60 * 1000;
const FOLDER = "application/vnd.google-apps.folder";

const lower = (email) => String(email).trim().toLowerCase();

// Every Drive account, read from the set of accounts and from the account
// hashes themselves, so an account missing from the set still counts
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

  const named = new Map(); // folderId -> [blogID]
  const byServiceAccount = new Map(); // serviceAccountId -> Set of folderIds
  const emails = new Set();
  for (const blogID of ids) {
    const type = await client.type(`${PREFIX}blogs:${blogID}`);
    if (type === "none") continue;
    if (type !== "hash") {
      console.log(`Skipping account ${blogID}: type ${type}, expected hash`);
      continue;
    }
    const account = await database.blog.get(blogID);
    if (account?.email) emails.add(lower(account.email));
    if (account?.folderId) {
      const id = String(account.folderId);
      if (!named.has(id)) named.set(id, []);
      named.get(id).push(blogID);
      const sa = account.serviceAccountId || "";
      if (!byServiceAccount.has(sa)) byServiceAccount.set(sa, new Set());
      byServiceAccount.get(sa).add(id);
    }
  }
  return { named, emails, byServiceAccount };
}

// The emails of the owners of every site whose sync method is Google Drive,
// and those sites that have no Drive account naming a folder
async function driveSiteOwners(named) {
  const withFolder = new Set([...named.values()].flat());
  const emails = new Set();
  const withoutFolder = [];
  for (const blogID of await Blog.getAllIDs()) {
    const blog = await Blog.get({ id: blogID });
    if (blog?.client !== "google-drive") continue;
    if (!withFolder.has(blogID)) withoutFolder.push(blogID);
    const user = blog.owner && (await User.getById(blog.owner));
    if (user?.email) emails.add(lower(user.email));
  }
  return { emails, withoutFolder };
}

async function hasMapping(folderId) {
  return (
    (await client.exists([
      `${PREFIX}${folderId}:folder`,
      `${PREFIX}${folderId}:path`,
    ])) > 0
  );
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

// Drive answers 404 for a file the service account can't see
const notFound = (err) => err?.code === 404 || err?.response?.status === 404;

// The ids of every folder the service account can see that holds a folder an
// account names on that service account
async function ancestorsOfNamed(drive, folderIds) {
  const ancestors = new Set();
  for (const folderId of folderIds) {
    let parents;
    try {
      ({
        data: { parents = [] },
      } = await drive.files.get({
        fileId: folderId,
        fields: "parents",
        supportsAllDrives: true,
      }));
    } catch (err) {
      if (!notFound(err)) throw err;
      continue;
    }
    while (parents.length) {
      const next = [];
      for (const id of parents) {
        if (ancestors.has(id)) continue;
        ancestors.add(id);
        try {
          const { data } = await drive.files.get({
            fileId: id,
            fields: "parents",
            supportsAllDrives: true,
          });
          next.push(...(data.parents || []));
        } catch (err) {
          // Not visible to the service account: the chain ends here. Any
          // other error stops the run, since a chain cut short would leave
          // a folder unprotected.
          if (!notFound(err)) throw err;
        }
      }
      parents = next;
    }
  }
  return ancestors;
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
        if (!notFound(err)) throw err;
      }
    }
    parents = next;
  }
  return false;
}

function folderEmails(folder) {
  return [
    folder.sharingUser?.emailAddress,
    ...(folder.owners || []).map((owner) => owner.emailAddress),
  ]
    .filter(Boolean)
    .map(lower);
}

// The accounts, read again once they are a minute old
let cached;
async function freshAccounts() {
  if (!cached || Date.now() - cached.at > ACCOUNTS_TTL_MS)
    cached = { at: Date.now(), ...(await accounts()) };
  return cached;
}

// Why a folder must keep its access, or null when it is unused
async function reasonToKeep(drive, folder, owners, holdsNamed) {
  const { named, emails } = await freshAccounts();
  if (named.has(folder.id)) return "named";
  if (await hasMapping(folder.id)) return "mapped";
  if (holdsNamed.has(folder.id)) return "holds a named folder";
  if (await insideNamed(drive, folder, named)) return "inside";
  const sharedAt = Date.parse(folder.sharedWithMeTime);
  if (!(Date.now() - sharedAt > RECENT_MS)) return "recent";
  const shared = folderEmails(folder);
  if (shared.some((email) => emails.has(email))) return "drive account";
  if (shared.some((email) => owners.has(email))) return "drive site";
  return null;
}

// Prints what Blot knows about one folder, without changing anything
async function inspectFolder(folderId, owners) {
  for (const { client_id: serviceAccountId } of config.google_drive
    .service_accounts) {
    const drive = await createDriveClient(serviceAccountId);
    let folder;
    try {
      ({ data: folder } = await drive.files.get({
        fileId: folderId,
        supportsAllDrives: true,
        fields:
          "id, trashed, parents, sharedWithMeTime, owners(emailAddress), sharingUser(emailAddress), capabilities(canEdit)",
      }));
    } catch (err) {
      console.log(`${serviceAccountId}: can't see the folder (${err.code})`);
      continue;
    }
    const { named, byServiceAccount } = await freshAccounts();
    const holdsNamed = await ancestorsOfNamed(
      drive,
      byServiceAccount.get(serviceAccountId) || []
    );
    console.log(`${serviceAccountId}: can see the folder`, {
      trashed: folder.trashed,
      canEdit: folder.capabilities?.canEdit,
      sharedWithMeTime: folder.sharedWithMeTime,
      hasVisibleParent: !!folder.parents?.length,
      namedBy: named.get(folderId) || [],
      mapped: await hasMapping(folderId),
      reasonToKeep: await reasonToKeep(drive, folder, owners, holdsNamed),
    });

    // The Blot accounts and sites of whoever shared or owns the folder
    for (const email of new Set(folderEmails(folder))) {
      const user = await User.getByEmail(email);
      if (!user) {
        console.log("  a sharer/owner with no Blot account of that email");
        continue;
      }
      console.log(`  Blot user ${user.uid}, ${user.blogs.length} sites:`);
      for (const blogID of user.blogs) {
        const blog = await Blog.get({ id: blogID });
        const account = await database.blog.get(blogID);
        console.log(
          `    ${blogID} ${blog?.handle} client=${blog?.client || "none"} driveFolder=${account?.folderId || "none"}`
        );
      }
    }
  }
}

async function main() {
  const serviceAccounts = config.google_drive.service_accounts || [];
  const { named } = await freshAccounts();
  if (!named.size) throw new Error("No Drive account names a folder: stopping");

  const { emails: owners, withoutFolder } = await driveSiteOwners(named);
  console.log(
    `${named.size} folders named by Drive accounts; ${withoutFolder.length} sites set to Google Drive have no folder (their owners' folders are kept)`
  );

  if (inspect) return inspectFolder(inspect, owners);

  const totals = { shared: 0, unused: 0 };
  const kept = {};
  const results = { removed: 0, gone: 0, failed: 0, "still visible": 0 };
  let attempted = 0;
  const foundOnly = new Set();

  for (const { client_id: serviceAccountId } of serviceAccounts) {
    const drive = await createDriveClient(serviceAccountId);
    const folders = await sharedFolders(drive);
    const { byServiceAccount } = await freshAccounts();
    const holdsNamed = await ancestorsOfNamed(
      drive,
      byServiceAccount.get(serviceAccountId) || []
    );
    totals.shared += folders.length;
    let unused = 0;

    for (const folder of folders) {
      const reason = await reasonToKeep(drive, folder, owners, holdsNamed);
      if (reason) {
        kept[reason] = (kept[reason] || 0) + 1;
        continue;
      }
      unused += 1;
      if (only && !only.has(folder.id)) continue;
      if (only) foundOnly.add(folder.id);
      if (!apply || attempted >= limit) {
        console.log(
          `Unused: ${folder.id} on ${serviceAccountId}, shared ${folder.sharedWithMeTime}`
        );
        continue;
      }

      attempted += 1;
      let result = await removeFolderAccess({
        folderId: folder.id,
        serviceAccountId,
      });
      if (result === "removed") {
        try {
          await drive.files.get({ fileId: folder.id, fields: "id" });
          result = "still visible";
        } catch (err) {
          if (err.code !== 404) result = "still visible";
        }
      }
      results[result] += 1;
      console.log(`${result}: ${folder.id} on ${serviceAccountId}`);
    }

    totals.unused += unused;
    console.log(
      `Service account ${serviceAccountId}: ${folders.length} folders shared, ${unused} unused`
    );
  }

  const pct = (n) =>
    totals.shared ? ((100 * n) / totals.shared).toFixed(1) + "%" : "0%";
  console.log(
    `All service accounts: ${totals.shared} folders shared, ${totals.unused} unused (${pct(totals.unused)}). Kept: ${Object.entries(
      kept
    )
      .map(([reason, n]) => `${reason} ${n}`)
      .join(", ")}`
  );
  for (const id of only || [])
    if (!foundOnly.has(id))
      console.log(`--only ${id}: not among the unused folders, left alone`);
  console.log(
    apply
      ? `Removed access to ${results.removed}, already gone ${results.gone}, failed ${results.failed}, still visible after removal ${results["still visible"]}`
      : "Dry run: nothing changed."
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
