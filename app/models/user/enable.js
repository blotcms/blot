const ensure = require("../../helper/ensure");
const setBlog = require("../blog/set");
const set = require("./set");

module.exports = async function enable(user, updates) {
  updates = updates || {};

  ensure(user, "object");
  ensure(updates, "object");

  const blogs = Array.isArray(user.blogs) ? user.blogs.slice() : [];

  updates.isDisabled = false;

  // Keep the persisted account flag unchanged until every blog is updated.
  // If a blog write fails, webhook redelivery can still retry this transition.
  await Promise.all(
    blogs.map(function (blogID) {
      return setBlog(blogID, { isDisabled: false });
    })
  );

  const changes = await set(user.uid, updates);

  // A reopened account is warned afresh if it ever closes again. Required
  // here so the warning's email module isn't loaded with models/user.
  await require("./deletionWarning").clear(user.uid);

  return changes;
};
