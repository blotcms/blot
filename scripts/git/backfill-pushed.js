// Marks every blog connected to Git, with a repository, as having been pushed
// to (database.markPushed), so its dashboard page shows the details for
// connecting another computer rather than the setup steps. Blot only started
// recording pushes with this change, and a blog set up before it has almost
// always been pushed to. Safe to re-run: a blog already marked is left alone.
//
//   node scripts/git/backfill-pushed.js            dry run: what it would do
//   node scripts/git/backfill-pushed.js --apply    marks them
//
// Prints the counts. Exits 0 unless a blog failed.
//
// On the production host, right after the deploy that records pushes:
//
//   docker exec -u 1000 blot-blue node scripts/git/backfill-pushed.js --apply
const Blog = require("../../app/models/blog");
const client = require("../../app/models/client");
const database = require("../../app/clients/git/database");
const repo = require("../../app/clients/git/repo");

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");

  if (args.some((arg) => arg !== "--apply")) {
    console.error("Usage: node scripts/git/backfill-pushed.js [--apply]");
    process.exit(2);
  }

  console.log(
    apply
      ? "Marking Git blogs as pushed"
      : "Dry run: nothing is marked (pass --apply to mark)"
  );

  const counts = { git: 0, marked: 0, already: 0, noRepository: 0, failed: 0 };
  const ids = (await Blog.getAllIDs()) || [];

  for (const id of ids) {
    try {
      const blog = await Blog.get({ id });
      if (!blog || blog.client !== "git") continue;
      counts.git++;

      if (await client.exists(database.pushedKey(id))) {
        counts.already++;
        continue;
      }

      if (!(await repo.exists(id))) {
        counts.noRepository++;
        continue;
      }

      if (apply) await database.markPushed(id);
      counts.marked++;
    } catch (err) {
      counts.failed++;
      console.error(id, "failed:", err.message);
    }
  }

  console.log(JSON.stringify(counts));
  return counts;
}

if (require.main === module) {
  main().then(
    (counts) => process.exit(counts.failed ? 1 : 0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}
