// Makes or takes down the CDN resources that serve one site (#3259), from a
// unit:
//
//   node scripts/cdn-spike/site.js setup <handle> <name> <hostname> [--no-dns]
//   node scripts/cdn-spike/site.js teardown <handle>
//   node scripts/cdn-spike/site.js fallback <handle>
//   node scripts/cdn-spike/site.js resume <handle>
//   node scripts/cdn-spike/site.js show <handle>
//
// <name> names the zones. <hostname> must already be a CNAME to the name
// setup points at the zone, <label>.host.<host> (app/helper/cdnSpike/dns.js);
// with --no-dns setup leaves that name alone. fallback sends readers to the
// proxy instead of the zone, and resume back. Switch the CDN on from the
// site's Flags page after setup.
const getBlog = require("../../app/models/blog/get");
const {
  setup,
  teardown,
  fallback,
  resume,
} = require("../../app/helper/cdnSpike/setup");
const site = require("../../app/helper/cdnSpike/site");

async function main() {
  const args = process.argv.slice(2);
  const pointDNS = !args.includes("--no-dns");
  const [command, handle, name, host] = args.filter((a) => a !== "--no-dns");
  const blog = handle && (await getBlog({ handle }));
  if (!blog)
    throw new Error(
      "usage: setup <handle> <name> <hostname> [--no-dns] | teardown | fallback | resume | show <handle>"
    );

  if (command === "setup") {
    const settings = await setup({
      blogID: blog.id,
      handle: blog.handle,
      name,
      host,
      pointDNS,
    });
    console.log("done", settings);
  } else if (command === "teardown") {
    await teardown({ blogID: blog.id });
    console.log("done");
  } else if (command === "fallback") {
    await fallback({ blogID: blog.id });
  } else if (command === "resume") {
    await resume({ blogID: blog.id });
  } else if (command === "show") {
    console.log(await site.stored(blog.id), await site.get(blog.id));
  } else {
    throw new Error("unknown command " + command);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
