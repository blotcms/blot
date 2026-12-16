const clfdate = require("../../helper/clfdate");
const api = require("./api");
const database = require("./database");

// Whether the person who connected a site can still push to its repository.
// Setup only lists repositories they can push to (setup/repositories.js),
// but Blot syncs and commits with the App's installation token, which keeps
// working after they are removed as a collaborator, leave the organization
// or are lowered to read. The hourly check (init.js) asks here and, when
// they can't, marks the site ACCESS_LOST, which stops its syncs and Blot's
// commits until it is reconnected.
//
//   check(blogID, record, { signal }) -> "granted" | "lost" | "unknown"
//
// Two requests with the installation token: the account by its ID, since a
// login can change (a new one is saved on the record), then their
// permission on the repository, which needs only the App's Metadata read
// permission. A 404 for either means no access: the account is gone, or it
// isn't a collaborator. Anything else that fails (GitHub down, a rate limit,
// no token) is "unknown", and the caller changes nothing.

const PUSH_ROLES = ["admin", "maintain", "write"];

function canPush(data) {
  return (
    !!data &&
    ((data.user &&
      data.user.permissions &&
      data.user.permissions.push === true) ||
      PUSH_ROLES.includes(data.permission) ||
      PUSH_ROLES.includes(data.role_name))
  );
}

async function check(blogID, record, { signal } = {}) {
  if (
    !record ||
    !record.github_user_id ||
    !record.installation_id ||
    !record.owner ||
    !record.repo
  )
    return "unknown";

  let token;

  // An installation that is gone or suspended is REAUTH_REQUIRED's business
  try {
    token = await api.installationToken(record.installation_id, { signal });
  } catch (err) {
    console.error(clfdate(), "GitHub: no token to check access", blogID, err);
    return "unknown";
  }

  try {
    const user = await api.getUserById(token, record.github_user_id, {
      signal,
    });

    if (user.login && user.login !== record.github_login) {
      await database.set(blogID, { github_login: user.login });
    }

    const data = await api.getCollaboratorPermission(
      token,
      record.owner,
      record.repo,
      user.login,
      { signal }
    );

    return canPush(data) ? "granted" : "lost";
  } catch (err) {
    if (err && err.code === "GITHUB_NOT_FOUND") return "lost";
    console.error(clfdate(), "GitHub: could not check access", blogID, err);
    return "unknown";
  }
}

module.exports = { check };
