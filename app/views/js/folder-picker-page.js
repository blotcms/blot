// Entry for pages which use the folder picker outside the template editor
// (the importers): built as folder-picker.min.js and loaded with defer.
const folderPicker = require("./folder-picker.js");

document.querySelectorAll("[data-folder-picker]").forEach(function (root) {
  folderPicker.init(root);
});
