const colors = require("../../app/helper/colors");
const eachUser = require("../each/user");
const getConfirmation = require("../util/getConfirmation");
const Blog = require("../../app/models/blog");
const removal = require("../../app/models/user/removal");
const deletionWarning = require("../../app/models/user/deletionWarning");

const argv = process.argv.slice(2);
const FAST_MODE = argv.indexOf("-fast") !== -1 || argv.indexOf("--fast") !== -1;
const HELP_FLAG = argv.indexOf("-h") !== -1 || argv.indexOf("--help") !== -1;
const FAST_CONFIRMATION_PROMPT = "Delete all <count> users? (y/n)";

function printUsage() {
  console.log("Usage: node scripts/user/delete-users-to-remove.js [-fast]");
  console.log("");
  console.log("Finds cancelled and overdue accounts that have passed their");
  console.log("grace period and are due for removal.");
  console.log("");
  console.log("Options:");
  console.log(
    "  -fast, --fast  list all candidates first and confirm once before deleting"
  );
  console.log("  -h, --help     show this help output");
}

if (HELP_FLAG) {
  printUsage();
  process.exit(0);
}

function overdueFor(user) {
  return removal.overdueFor(user);
}

function describeUser(candidate, blogs) {
  const lines = [];

  lines.push(
    "Delete " +
      candidate.reason +
      " account " +
      colors.yellow(candidate.user.email) +
      " " +
      colors.dim(candidate.user.uid) +
      "?"
  );

  lines.push("- " + candidate.description);

  blogs.forEach(function (blog) {
    if (!blog) return;
    lines.push(
      "- blog: " +
        colors.yellow(blog.title) +
        " " +
        colors.dim(blog.id) +
        " " +
        (blog.domain || blog.handle)
    );
  });

  return lines.join("\n");
}

function describeCandidateSummary(candidate) {
  return [
    colors.yellow(candidate.user.email),
    colors.dim(candidate.user.uid),
    "reason=" + candidate.reason,
    candidate.description,
  ].join(" | ");
}

function logUserError(user, action, err) {
  console.error(
    colors.red(
      "Error " +
        action +
        " " +
        user.email +
        " " +
        user.uid +
        ": " +
        ((err && err.message) || err)
    )
  );
}

// The same checks as the daily job just before it removes an account: still
// closed, still due, and Stripe and PayPal agree
async function deleteAccount(user) {
  const fresh = await removal.confirmRemoval(user.uid);

  if (fresh.keep) throw new Error("kept, " + fresh.keep);

  await removal.deleteAccount(fresh.user);
}

async function collectCandidates() {
  const candidates = [];

  async function withBlogs(user, candidate) {
    let blogs;

    try {
      blogs = await Promise.all(
        (user.blogs || []).map(function (blogID) {
          return Blog.get({ id: blogID });
        })
      );
    } catch (err) {
      logUserError(user, "loading blogs for", err);
      return;
    }

    candidate.blogs = blogs.filter(Boolean);
    candidates.push(candidate);
  }

  await eachUser(async function (user) {
    let overdue;

    try {
      overdue = await overdueFor(user);
    } catch (err) {
      logUserError(user, "checking overdue status for", err);
      return;
    }

    const candidate = removal.removalCandidate(user, overdue);

    if (!candidate) return;

    // Not until the daily job has warned the customer and the date the
    // warning gave has come (confirmRemoval checks this again)
    let held;

    try {
      held = await deletionWarning.holdReason(
        user.uid,
        removal.deletionDueAt(user, overdue)
      );
    } catch (err) {
      logUserError(user, "checking the deletion warning for", err);
      return;
    }

    if (held) {
      console.log(colors.dim("Not yet " + user.email + ": " + held));
      return;
    }

    await withBlogs(user, candidate);
  });

  return candidates;
}

async function runFastMode(candidates) {
  if (!candidates.length) return 0;

  candidates.forEach(function (candidate, index) {
    console.log(index + 1 + ". " + describeCandidateSummary(candidate));
  });

  const prompt = FAST_CONFIRMATION_PROMPT.replace("<count>", candidates.length);

  const yes = await getConfirmation(prompt);

  if (!yes) {
    console.log(colors.red("Deletion cancelled."));
    return 0;
  }

  let deleted = 0;

  for (const candidate of candidates) {
    try {
      await deleteAccount(candidate.user);
    } catch (deleteErr) {
      logUserError(candidate.user, "deleting", deleteErr);
      continue;
    }

    deleted += 1;
    console.log(colors.green("Deleted " + candidate.user.email));
  }

  return deleted;
}

async function runInteractiveMode(candidates) {
  let deleted = 0;

  for (const candidate of candidates) {
    const yes = await getConfirmation(describeUser(candidate, candidate.blogs));

    if (!yes) {
      console.log(colors.red("Skipped " + candidate.user.email));
      continue;
    }

    try {
      await deleteAccount(candidate.user);
    } catch (deleteErr) {
      logUserError(candidate.user, "deleting", deleteErr);
      continue;
    }

    deleted += 1;
    console.log(colors.green("Deleted " + candidate.user.email));
  }

  return deleted;
}

async function run() {
  console.log(
    "Scanning for cancelled and overdue users that passed their grace period..."
  );
  if (!FAST_MODE) {
    console.log("Tip: use -fast to review all candidates and confirm once.");
  }

  const candidates = await collectCandidates();

  const deleted = FAST_MODE
    ? await runFastMode(candidates)
    : await runInteractiveMode(candidates);

  console.log("Done. Candidates:", candidates.length, "Deleted:", deleted);
  process.exit();
}

run().then(
  function () {
    process.exit(0);
  },
  function (err) {
    console.error(err);
    process.exit(1);
  }
);
