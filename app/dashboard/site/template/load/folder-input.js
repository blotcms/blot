const folderPath = require("dashboard/util/folder-path");

// The folder a template reads when `folder_root` is empty or missing
const DEFAULT_FOLDER_ROOT = "/Posts";

// Only the exact key `folder_root` is a folder picker. A key which merely
// contains "folder", such as `demo_folder` (the name of a documentation demo
// blog), is not a path in the blog's folder and keeps being a plain local.
const KEY = "folder_root";

module.exports = async function folderInput(req, res, next) {
  res.locals.folder_root_control = null;

  const locals = (req.template && req.template.locals) || {};

  if (!Object.prototype.hasOwnProperty.call(locals, KEY)) return next();

  // Empty or missing means the default folder
  const value = typeof locals[KEY] === "string" ? locals[KEY] : "";
  const control = {
    key: KEY,
    id: "locals." + KEY,
    name: "locals." + KEY,
    foldersURL: res.locals.dashboardBase + "/folders",
    defaultPath: DEFAULT_FOLDER_ROOT,
    label: "Folder",
    value,
    placeholder: DEFAULT_FOLDER_ROOT,
    error: null,
    // The first level of the site's folder, so the field suggests folders
    // before any script runs
    options: [],
  };

  try {
    const path = folderPath.normalize(value || DEFAULT_FOLDER_ROOT);

    if (path === null) {
      control.error = "A folder can't contain ..";
    } else if ((await folderPath.find(req.blog.id, path)) === null) {
      control.error = "This folder doesn't exist";
    }

    control.options = (await folderPath.directories(req.blog.id, "/")).map(
      (name) => "/" + name
    );
  } catch (err) {
    // Whether the folder exists is a courtesy: if storage can't say, show
    // the control without an error rather than breaking the whole editor
    console.log("folder_root", req.blog && req.blog.id, err);
  }

  res.locals.folder_root_control = control;
  next();
};
