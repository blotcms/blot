const database = require("./database");

// The site's folder on GitHub, for "Open in GitHub" on the Folder page and
// the site's GitHub page: https://github.com/<owner>/<repo>/tree/<branch>/<folder>.
// null when the site isn't connected to a repository yet.
module.exports = async function getFolderUrl(blogID) {
  const record = await database.get(blogID);

  if (!record || !record.owner || !record.repo || !record.repo_id) return null;

  const encode = (path) =>
    String(path).split("/").filter(Boolean).map(encodeURIComponent).join("/");

  let url =
    "https://github.com/" +
    encodeURIComponent(record.owner) +
    "/" +
    encodeURIComponent(record.repo);

  if (record.branch) url += "/tree/" + encode(record.branch);
  if (record.branch && record.path) url += "/" + encode(record.path);

  return url;
};
