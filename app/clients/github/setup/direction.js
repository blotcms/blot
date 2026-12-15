const database = require("../database");
const { blotHasFiles, repoHasFiles } = require("./files");

// What to copy when a site has just been connected to a folder in a
// repository: "none" when neither side has files, "blot" (upload Blot's
// files to the repository) when only Blot's folder has any, "github"
// (download the repository's) when only the repository's folder has, and
// "ask" when both do: the person chooses, and nothing is merged.
async function decide(blogID, record) {
  record = record || (await database.get(blogID));

  const [blot, github] = await Promise.all([
    blotHasFiles(blogID),
    repoHasFiles(record),
  ]);

  if (blot && github) return "ask";
  if (blot) return "blot";
  if (github) return "github";
  return "none";
}

module.exports = decide;
