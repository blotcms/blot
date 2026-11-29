const fs = require("fs-extra");
const config = require("config");
const { hashFolder } = require("./contents");
const { keyFor } = require("./publishZip");
const VIEW_DIRECTORY = config.views_directory + "/folders";
const FOLDER_DIRECTORY = require("helper/rootDir") + "/app/templates/folders";
const MANIFEST_PATH = VIEW_DIRECTORY + "/manifest.json";
const THUMB_DIRECTORY = VIEW_DIRECTORY + "/thumbs";

// The homepage and /templates cards show each folder's top level as icons
// on hover (documentation/build/templates.js). Its first pictures get small
// thumbnails as their icons: 128px for the 64px icons on a retina screen.
// Only the first few, as only those fit in the card's window.
const THUMBS_PER_FOLDER = 20;
const THUMB_SIZE = 128;
const IMAGE = /\.(jpe?g|png|gif|webp|avif|tiff?)$/i;

const buildFolderTree = (directoryPath, depth = 0, relativePath = "") => {
  return fs.readdirSync(directoryPath).map((name) => {
    const nodePath = directoryPath + "/" + name;
    const stat = fs.statSync(nodePath);
    const normalizedPath = relativePath ? relativePath + "/" + name : name;

    if (stat.isDirectory()) {
      return {
        name,
        type: "directory",
        children: buildFolderTree(nodePath, depth + 1, normalizedPath),
        depth,
        path: normalizedPath,
      };
    }

    return {
      name,
      type: "file",
      children: [],
      depth,
      path: normalizedPath,
    };
  });
};

const buildDisplayTree = (nodes) => {
  return nodes.map((node) => {
    const displayNode = {
      name: node.name,
      type: node.type,
      depth: node.depth,
      path: node.path,
    };

    if (node.type !== "directory") {
      displayNode.children = [];
      return displayNode;
    }

    if (node.depth > 2) {
      displayNode.collapsed = true;
      displayNode.children = [];
      return displayNode;
    }

    displayNode.children = buildDisplayTree(node.children || []);
    return displayNode;
  });
};

// Writes manifest.json: for each demo folder, its tree (the folder preview on
// its template pages) and the path of its download ZIP on the CDN,
// /folders/<name>-<hash>.zip. The ZIPs themselves aren't built here: the
// deploy uploads them to the storage bucket under the same hash
// (./publishZip, scripts/deploy/demo-folders.js), so the image carries
// neither the folders nor their ZIPs (#2940).
// Writes a WebP thumbnail for each of the first pictures in the folder's top
// level and puts its path, from the views directory, on the tree's node as
// "thumb". The name carries a hash of the picture, so a changed picture gets
// a new URL.
const addThumbnails = async (folder, nodes) => {
  const sharp = require("sharp");
  const crypto = require("crypto");
  const pictures = nodes
    .filter((node) => node.type === "file" && IMAGE.test(node.name))
    .slice(0, THUMBS_PER_FOLDER);

  for (const node of pictures) {
    const source = FOLDER_DIRECTORY + "/" + folder + "/" + node.path;
    try {
      const bytes = await fs.readFile(source);
      const hash = crypto.createHash("sha1").update(bytes).digest("hex");
      const name = hash.slice(0, 12) + ".webp";
      const destination = THUMB_DIRECTORY + "/" + folder + "/" + name;
      if (!(await fs.pathExists(destination))) {
        await fs.ensureDir(THUMB_DIRECTORY + "/" + folder);
        await sharp(bytes)
          .rotate()
          .resize(THUMB_SIZE, THUMB_SIZE, { fit: "inside" })
          .webp({ quality: 72 })
          .toFile(destination);
      }
      node.thumb = "/folders/thumbs/" + folder + "/" + name;
    } catch (err) {
      // A picture sharp can't read keeps its generic icon
      console.log("Demo folder thumbnail failed:", source, err.message);
    }
  }
};

const main = async () => {
  const folders = fs
    .readdirSync(FOLDER_DIRECTORY)
    .filter((i) => i.indexOf(".") === -1)
    .filter((i) => fs.statSync(FOLDER_DIRECTORY + "/" + i).isDirectory());

  const manifest = {};

  for (const folder of folders) {
    const fullTree = buildFolderTree(FOLDER_DIRECTORY + "/" + folder);
    const hash = await hashFolder(FOLDER_DIRECTORY + "/" + folder);
    const displayTree = buildDisplayTree(fullTree);
    await addThumbnails(folder, displayTree);
    manifest[folder] = {
      fullTree,
      displayTree,
      zip: "/" + keyFor(folder, hash),
    };
  }

  fs.ensureDirSync(VIEW_DIRECTORY);
  fs.writeJsonSync(MANIFEST_PATH, manifest, { spaces: 2 });
};

if (require.main === module) {
  main().then(
    () => process.exit(),
    (err) => {
      throw err;
    }
  );
}

module.exports = main;
module.exports.buildFolderTree = buildFolderTree;
module.exports.buildDisplayTree = buildDisplayTree;
