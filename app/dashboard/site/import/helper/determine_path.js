const slugify = require("./slugify");
const join = require("path").join;
const moment = require("moment");
const truncateName = require("./truncate_name");

module.exports = function (output_directory) {
  return async function (entry) {
    let relative_path_without_extension;
    const slug = slugify(
      entry.slug ||
        entry.title ||
        (entry.dateStamp && entry.dateStamp.toString()) ||
        "untitled"
    );

    let name = slug || entry.name;

    name = name.split("/").join("-");
    name = truncateName(name, 150);

    // An unpublished page is a draft first: a file in Pages/ is published
    if (entry.draft) {
      relative_path_without_extension = join("Drafts", name);
    } else if (entry.page) {
      relative_path_without_extension = join("Pages", name);
    } else if (entry.dateStamp) {
      relative_path_without_extension = join(
        moment(entry.dateStamp).format("YYYY"),
        moment(entry.dateStamp).format("MM") +
          "-" +
          moment(entry.dateStamp).format("DD") +
          "-" +
          name
      );
    } else {
      relative_path_without_extension = join("Undated", name);
    }

    entry.path = join(output_directory, relative_path_without_extension);

    return entry;
  };
};
