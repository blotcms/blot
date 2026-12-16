const mustache = require("mustache");
const decode = require("he").decode;
const template_directory = __dirname + "/templates";
const determine_icon = require("./determine_icon");

const MAX_NAME_LENGTH = 60;

function truncateMiddle(name, maxLength) {
  if (name.length <= maxLength) return name;

  const ellipsis = "...";
  const available = maxLength - ellipsis.length;
  const front = Math.ceil(available / 2);
  const back = Math.floor(available / 2);

  return name.slice(0, front) + ellipsis + name.slice(name.length - back);
}

// Pre text is the content of the pre
// tag containing the list of files and
// folders inside the folder window.
module.exports = function render_folder(pre_text, classes, title) {
  let file;
  const files = pre_text.split("\n");

  for (let i = 0; i < files.length; i++) {
    file = {};
    file.name = decode(files[i].trim());
    file.displayName = truncateMiddle(file.name, MAX_NAME_LENGTH);
    file.depth = Math.floor(files[i].indexOf(files[i].trim()) / 2);
    file.nested = file.depth !== 0;
    file.open = false;

    // Indicate the parent folder for this file
    // we use this info to rotate the arrow next to the
    // folder icon in the finder.
    if (file.nested && files[i - 1].depth < file.depth)
      files[i - 1].open = "open";

    file.file = file.name.indexOf(".") > -1;
    file.folder = !file.file;

    if (file.file) file.extension = determine_icon(file.name);

    if (file.open) file.open = "open";
    else file.open = "";

    if (file.nested) file.nested = "nested";
    else file.nested = "";

    if (file.folder) file.folder = "folder";
    else file.folder = "";

    if (file.file) file.file = "file";
    else file.file = "";

    files[i] = file;
  }

  const output = mustache.render(
    require("fs-extra").readFileSync(
      template_directory + "/folder.mustache",
      "utf8"
    ),
    {
      contents: files,
      classes: classes.map(function (c) {
        return { class: c };
      }),
      title: title || "Folder",
    }
  );

  return output;
};
