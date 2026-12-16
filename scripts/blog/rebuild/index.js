const colors = require("../../../app/helper/colors");
const get = require("../../get/blog");
const rebuild = require("../../../app/sync/rebuild");

async function main() {
  const { blog } = await get(process.argv[2]);

  const options = {};

  try {
    await rebuild(blog.id, options);
  } catch (err) {
    console.error(colors.red("Error:", err.message));
    return process.exit(1);
  }

  process.exit();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
