const clfdate = require("helper/clfdate");
const createDriveClient = require("./createDriveClient");

// Takes the service account off a folder's sharing, so a folder whose blog
// disconnected is no longer shared with Blot and Blot keeps no access to it.
// The customer shared the folder with the service account as an Editor
// (routes/setup.js), so the account removes its own permission: it looks up
// its permission id, which is the same on every file, and deletes it.
//
// Best effort: a disconnect must finish even when Drive refuses, so an error
// is logged and swallowed. Drive refuses when the access comes from a shared
// drive's membership or a shared parent folder rather than from the folder
// itself, and answers 404 when the folder is gone or no longer shared.
async function removeFolderAccess({ folderId, serviceAccountId }) {
  if (!folderId || !serviceAccountId) return;

  try {
    const drive = await createDriveClient(serviceAccountId);
    const { data } = await drive.about.get({ fields: "user(permissionId)" });
    const permissionId = data?.user?.permissionId;
    if (!permissionId) return;

    await drive.permissions.delete({
      fileId: folderId,
      permissionId,
      supportsAllDrives: true,
    });
  } catch (err) {
    if (err?.code === 404 || err?.response?.status === 404) return;
    console.error(
      clfdate(),
      "Google Drive Client",
      `Could not remove access to folder ${folderId}:`,
      err?.message || err
    );
  }
}

module.exports = removeFolderAccess;
