// Puts a screenshot of a featured site's home page on Discover (#2639): a
// card without a date which the maintainer places in the timeline to show off
// one of the sites in app/documentation/featured/sites.txt.
//
//   node scripts/discover/screenshot.js <featured host or page URL>
//     [--file <image>] [--below <post URL or ID>]
//
// The home page, or the page whose URL is given (e.g.
// https://example.com/works), is screenshotted at the desktop size, in the
// sandbox's browser jail on production, and the card links to that page.
// --file uses an image of your own instead. The card goes at the top of the
// timeline, or with --below just under that post. Its text
// is set with manage.js set-text, and it is removed with manage.js remove.
// A site has one screenshot at a time: once the new one is added, its older
// ones are removed. Its posts stay.
// The site must have Discover on: unlike add.js, this doesn't turn it on.

const os = require("os");
const fs = require("fs-extra");
const { join } = require("path");
const Discover = require("../../app/models/discover");
const screenshot = require("../../app/helper/screenshot");
const blogForHost = require("../../app/documentation/featured/blogForHost");
const { postID } = require("./manage");

const SITES = join(__dirname, "../../app/documentation/featured/sites.txt");

function usage(message) {
  if (message) console.error(message + "\n");
  console.error(
    "Usage: node scripts/discover/screenshot.js <featured host or page URL> [--file <image>] [--below <post URL or ID>]"
  );
  process.exit(2);
}

function parse(argv) {
  const options = {};

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file" && argv[i + 1] !== undefined) {
      options.file = argv[++i];
    } else if (argv[i] === "--below" && argv[i + 1] !== undefined) {
      options.below = argv[++i];
    } else if (!argv[i].startsWith("--") && !options.host) {
      const address = argv[i].replace(/^https?:\/\//, "");
      options.host = address.replace(/\/.*$/, "").toLowerCase();
      options.path = address.slice(address.indexOf("/") + 1 || address.length);
    } else {
      usage("Unknown argument: " + argv[i]);
    }
  }

  if (!options.host) usage();

  return options;
}

// Resolves to the line of sites.txt for the host, with or without www.
async function featuredHost(host) {
  const bare = (value) => value.replace(/^www\./, "");
  const text = await fs.readFile(SITES, "utf-8");

  return text
    .split("\n")
    .map((line) => line.trim().split(" ")[0].toLowerCase())
    .find((featured) => featured && bare(featured) === bare(host));
}

async function capture(url) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), "discover-screenshot-"));
  const path = join(dir, "home.png");

  try {
    await screenshot(url, path);
    return await fs.readFile(path);
  } finally {
    await fs.remove(dir);
  }
}

async function main(argv) {
  const options = parse(argv);
  const host = await featuredHost(options.host);

  if (!host) throw new Error("Not a featured site: " + options.host);

  const blog = await blogForHost(host);

  if (!blog) throw new Error("No site for " + host);
  if (blog.isDisabled) throw new Error(host + " is disabled");
  if (blog.includeInDiscover === false)
    throw new Error(host + " has turned off Discover");

  let score;

  if (options.below) {
    score = await Discover.scoreBelow(await postID(options.below));
    if (score === null) throw new Error("Not on Discover: " + options.below);
  }

  const data = options.file
    ? await fs.readFile(options.file)
    : await capture("https://" + host + "/" + (options.path || ""));

  const record = await Discover.addScreenshot(blog.id, data, {
    score,
    path: "/" + (options.path || ""),
  });

  console.log("Added screenshot", record.id, "of", host);

  for (const id of await Discover.removeOtherScreenshots(blog.id, record.id))
    console.log("Removed older screenshot", id);
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(async () => {
      await screenshot.shutdown();
      process.exit(0);
    })
    .catch((err) => {
      console.error(err.message || err);
      process.exit(1);
    });
}

module.exports = { main };
