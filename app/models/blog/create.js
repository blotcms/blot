const ensure = require("helper/ensure");
const extend = require("helper/extend");
const defaults = require("./defaults");
const client = require("models/client");
const key = require("./key");
const set = require("./set");
const folder = require("storage/folder");
const User = require("../user");
const validate = require("./validate");
const generateID = require("./generateID");
const _ = require("lodash");

const UID_PLACEHOLDER = "";

// Resolves to the new blog. Rejects with validate's errors object (fields
// mapped to errors) or the error that stopped the creation.
module.exports = async function create(uid, info) {
  ensure(uid, "string").and(info, "object");

  let blogs;
  let blog;
  let title;
  let blogID;

  // Determine a title for the new blog. Falls
  // back to the handle then a placeholder
  if (info.title) {
    title = info.title;
  } else if (info.handle) {
    title = info.handle;
  } else {
    title = "Untitled blog";
  }

  blogID = generateID();

  blog = {
    owner: uid,
    id: blogID,
    title: title,
    client: "",
    timeZone: info.timeZone || "UTC",
    dateFormat: info.dateFormat || "M/D/YYYY",
  };

  const blogDefaults = _.cloneDeep(defaults);

  extend(blog).and(info).and(blogDefaults);

  await validate(UID_PLACEHOLDER, blog);

  const user = await User.getById(uid);
  if (!user) throw new Error("No user");

  blogs = user.blogs || [];
  blogs.push(blogID);

  await User.set(uid, { blogs: blogs, lastSession: blogID });

  await client.sAdd(key.ids, blogID);
  await set(blogID, blog);

  // A new blog's folder is empty, but must exist
  await folder.mkdir(blogID, "/");

  return blog;
};
