// This middleware appends the list of featured sites
// to the view used to render a page. It filters the
// list asynchronously to ensure that featured sites
// still point to Blot. This filtering should not block
// the server's boot. This filtering is also rescheduled
// once per day to ensure sites are fresh.
const fs = require("fs-extra");
const config = require("../../config");
const { CATEGORIES } = require("./categories");

const modify = (i) => {
  return i[0].toUpperCase() + i.slice(1);
};

// The parsed list, kept until the file changes: check.js rewrites it once a
// day, perhaps from another process, so each request compares the file's
// modification time and size rather than reading and parsing it again
let cached = { key: null, featured: null };

const loadFeatured = async () => {
  const featuredPath = config.data_directory + "/featured/featured.json";

  let stat = await fs.stat(featuredPath).catch(() => null);

  // if the JSON file doesn't exist, attempt to create it by copying the seed data
  if (!stat) {
    await fs.copy(__dirname + "/featured.json", featuredPath);
    stat = await fs.stat(featuredPath);
  }

  const key = stat.mtimeMs + ":" + stat.size;

  if (cached.key === key) return cached.featured;

  try {
    const json = await fs.readFile(featuredPath, "utf-8");
    const parsed = JSON.parse(json);

    const featured = {
      ...parsed,
      sites: parsed.sites.map((i) => {
        return {
          ...i,
          bio: modify(i.bio),
          // The avatar's WebP copy, a third of the JPEG's bytes, which the
          // documentation build makes beside it (build/featured-avatar.js)
          image: i.image && i.image.replace(/\.jpg$/, ".webp"),
          host_without_www: i.host.replace(/^www\./, ""),
        };
      }),
    };

    cached = { key, featured };
    return featured;
  } catch (e) {
    console.error(e);
  }
};

module.exports = async function (req, res, next) {
  try {
    res.locals.featured = await loadFeatured();
    res.locals.categories = CATEGORIES.map((category) => ({
      slug: category.slug,
      label: category.label,
      href: `/discover/people/${category.slug}`,
      active: req.params.category === category.slug,
    }));
    res.locals.allCategoriesActive = !req.params.category;
    next();
  } catch (err) {
    next(err);
  }
};

module.exports.load = loadFeatured;
