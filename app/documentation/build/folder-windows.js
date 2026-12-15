const fs = require("fs-extra");
const { join, basename } = require("path");
const { versionOf } = require("../tools/cdn-url-helper");

// The homepage's folder pictures (scripts/documentation/render-windows.js
// makes them, in images/folders/<slug>/<os>-<theme>-<width>.avif). A CDN
// URL carries its file's own version, which js/home-folders.js can't work
// out, so this writes each one's, by template and name, to PATH:
// { "album": { "mac-light-324": "1a2b3c4d", ... }, ... }. The page fetches
// it once it has loaded, rather than carrying every URL in its HTML.
const PATH = "/folder-windows.json";
const FOLDERS = "/images/folders";

const build =
  ({ destination }) =>
  async () => {
    const versions = {};
    const directory = join(destination, FOLDERS);
    const slugs = (await fs.pathExists(directory))
      ? await fs.readdir(directory)
      : [];

    for (const slug of slugs.sort()) {
      const files = await fs.readdir(join(directory, slug)).catch(() => []);
      for (const file of files.filter((f) => f.endsWith(".avif")).sort()) {
        const version = versionOf(destination, `${FOLDERS}/${slug}/${file}`);
        if (!version) continue;
        versions[slug] = versions[slug] || {};
        versions[slug][basename(file, ".avif")] = version;
      }
    }

    await fs.outputJson(join(destination, PATH), versions);
  };

build.PATH = PATH;
build.FOLDERS = FOLDERS;

module.exports = build;
