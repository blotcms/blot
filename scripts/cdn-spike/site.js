// Makes or takes down the CDN resources that serve one site (#3259), from a
// unit:
//
//   node scripts/cdn-spike/site.js setup <handle> <name> <hostname>
//   node scripts/cdn-spike/site.js teardown <handle>
//   node scripts/cdn-spike/site.js show <handle>
//
// <name> names the zones and the script; <hostname> must already point at
// <name>.b-cdn.net through a name Blot controls (app/helper/cdnSpike/README.md).
// Switch the CDN on from the site's Flags page afterwards.
const getBlog = require("models/blog/get");
const { setup, teardown } = require("helper/cdnSpike/setup");
const site = require("helper/cdnSpike/site");

async function main() {
  const [command, handle, name, host] = process.argv.slice(2);
  const blog = handle && (await getBlog({ handle }));
  if (!blog)
    throw new Error(
      "usage: setup <handle> <name> <hostname> | teardown <handle> | show <handle>"
    );

  if (command === "setup") {
    const settings = await setup({
      blogID: blog.id,
      handle: blog.handle,
      name,
      host,
    });
    console.log("done", settings);
  } else if (command === "teardown") {
    await teardown({ blogID: blog.id });
    console.log("done");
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
