// Turns off the analytics plugin on blogs with a Universal Analytics ID
// (starts with UA-). Google stopped processing those in 2023/2024, so they
// collect nothing, and Blot no longer supports them.
//
//   node scripts/blog/remove-ua-analytics.js           (dry run)
//   node scripts/blog/remove-ua-analytics.js --apply
//
// It saves with Blog.set, the model call the dashboard uses, so a blog's
// cacheID is bumped, its template CDN manifest is rebuilt and its caches are
// flushed, and its pages and script.js stop including the old ID. It never
// touches a blog folder. Safe to re-run: a blog it already changed no longer
// matches.

// A blog matches when its analytics plugin has provider Google and a tracking
// ID starting with UA-, enabled or not, so no old ID is left stored. The
// change clears the ID, so a re-run finds nothing.
function matches(blog) {
  const analytics = blog && blog.plugins && blog.plugins.analytics;

  if (!analytics) return false;

  const { provider, trackingID } = analytics.options || {};

  if (!provider || !provider.Google) return false;

  return (
    typeof trackingID === "string" &&
    trackingID.trim().toUpperCase().indexOf("UA-") === 0
  );
}

// The plugin settings after switching analytics off
function disabled(plugins) {
  return {
    ...plugins,
    analytics: {
      ...plugins.analytics,
      enabled: false,
      options: { provider: { None: "selected" }, trackingID: "" },
    },
  };
}

async function main(argv = process.argv.slice(2)) {
  const Blog = require("../../app/models/blog");
  const apply = argv.includes("--apply");
  let total = 0;

  for (const id of await Blog.getAllIDs()) {
    const blog = await Blog.get({ id });

    if (!matches(blog)) continue;

    total++;
    console.log(
      id,
      blog.handle,
      blog.plugins.analytics.enabled ? "enabled" : "already off"
    );

    if (apply) await Blog.set(id, { plugins: disabled(blog.plugins) });
  }

  console.log(
    apply
      ? `Turned off analytics on ${total} blogs`
      : `${total} blogs would change. Run again with --apply to save`
  );
}

module.exports = { matches, disabled };

if (require.main === module)
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
